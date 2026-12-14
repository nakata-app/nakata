// SwarmQueue — 100-200 agent'lık swarm için SQLite görev kuyruğu.
// taskboard.db'deki mevcut `tasks` tablosuna claim/lease alanları ekler.
//
// Claim pattern: tek statement UPDATE...RETURNING; lock contention olursa
// bounded jitter ile retry. V5 (32 worker / 200 task) 0 çift claim
// doğrulandı. Lease: heartbeat 30 sn, sweep 120 sn (4×) stale'i geri
// alır, retry 30/60/120 sn backoff. Result metinleri SQLite'a gider;
// wire'a yalnız ≤1KB olay bildirimi (SQLite tek doğruluk kaynağı).

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Statement } from "bun:sqlite";
import { Database } from "bun:sqlite";

export interface ClaimedTask {
	id: number;
	title: string;
	description: string;
}

export interface SwarmTaskRecord extends ClaimedTask {
	status: string;
	error: string | null;
	deps: string;
}

const SWEEP_LEASE_MS = 120_000; // 4 × 30 sn heartbeat
const RETRY_BASE_MS = 30_000;

/** Only retry genuine SQLite write contention. The default 5-second SQLite
 * busy timeout remains authoritative; never block the JS loop on a successful
 * claim and never suppress unrelated SQLite errors. */
function isSqliteLockContention(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string" && /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)) return true;
	const message = error instanceof Error ? error.message : "";
	return /SQLITE_(?:BUSY|LOCKED)\b|database (?:is )?locked|database table is locked/i.test(message);
}

function retryBusy<T>(operation: () => T): T {
	const maxAttempts = 6;
	for (let attempt = 0; ; attempt++) {
		try {
			return operation();
		} catch (error) {
			if (!isSqliteLockContention(error) || attempt >= maxAttempts - 1) throw error;
			Bun.sleepSync(1 + Math.floor(Math.random() * 9));
		}
	}
}

export class SwarmQueue {
	private db: Database;
	private claimStmt!: Statement;
	private claimUnlimitedStmt!: Statement;
	private activeCountStmt!: Statement;
	private lastAtCapacity = 0;
	private addStmt!: Statement;
	private getRetriesStmt!: Statement;
	private failBlockedDependentsStmt!: Statement;
	private hasPendingDependentsStmt!: Statement;
	private setMetaStmt!: Statement;
	private getMetaStmt!: Statement;
	private heartbeatStmt!: Statement;
	private completeStmt!: Statement;
	private failStmt!: Statement;
	private sweepUpdateStmt!: Statement;
	private statsStmt!: Statement;

	constructor(readonly dbPath: string) {
		// SQLite creates the database file, but it does not create a missing parent
		// directory. The standalone CLI must therefore work on a fresh runtime home
		// rather than assuming ~/.svelka already exists.
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new Database(dbPath);
		this.db.exec("PRAGMA journal_mode=WAL");
		this.db.exec("PRAGMA busy_timeout=5000");
		this.db.exec("PRAGMA synchronous=NORMAL");
		this.db.exec("PRAGMA wal_autocheckpoint=1000");
		this.db.transaction(() => this.migrate()).immediate();
		this.prepare();
	}

	/** taskboard şema bootstrap + claim/lease kolonları (idempotent migrate). */
	private migrate(): void {
		// Boş DB'de tablo yok — svelka taskboard şemasını bootstrap et.
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS swarm_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS tasks (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				title TEXT NOT NULL,
				description TEXT DEFAULT '',
				status TEXT NOT NULL DEFAULT 'pending',
				deps TEXT DEFAULT '[]',
				worker TEXT,
				result TEXT,
				error TEXT,
				retries INTEGER DEFAULT 0,
				max_retries INTEGER DEFAULT 3,
				priority INTEGER DEFAULT 0,
				created_at TEXT DEFAULT (datetime('now')),
				updated_at TEXT DEFAULT (datetime('now'))
			);
		`);
		const cols = this.db
			.prepare(`SELECT name FROM pragma_table_info('tasks')`)
			.all() as Array<{ name: string }>;
		const has = (n: string) => cols.some((c) => c.name === n);
		if (!has("claim")) this.db.exec(`ALTER TABLE tasks ADD COLUMN claim TEXT`);
		if (!has("claim_ts")) this.db.exec(`ALTER TABLE tasks ADD COLUMN claim_ts INTEGER`);
		if (!has("backoff_until")) this.db.exec(`ALTER TABLE tasks ADD COLUMN backoff_until INTEGER`);
		// Keep the hot claim/sweep predicates indexed after legacy columns exist.
		this.db.exec(`
			CREATE INDEX IF NOT EXISTS idx_tasks_status_priority ON tasks(status, priority DESC, id);
			CREATE INDEX IF NOT EXISTS idx_tasks_running_claim_ts ON tasks(status, claim_ts);
			CREATE INDEX IF NOT EXISTS idx_tasks_status_backoff ON tasks(status, backoff_until);
			CREATE INDEX IF NOT EXISTS idx_tasks_pending_deps ON tasks(status)
				WHERE deps IS NOT NULL AND deps != '[]' AND deps != '';
		`);
	}

	private prepare(): void {
		// Both variants are compiled once. Without a capacity limit, the SQLite
		// statement must not evaluate the running-task COUNT(*) subquery at all.
		// The limited variant keeps its capacity guard inside the atomic UPDATE.
		const claimSQL = (capacityFilter: string) => `
			UPDATE tasks SET claim = $wid, claim_ts = $ts, status = 'running', result = NULL, updated_at = datetime('now')
			WHERE id = (
				SELECT id FROM tasks
				WHERE status = 'pending'
				  AND (
					deps IS NULL OR deps = '[]' OR deps = '' OR
					NOT EXISTS (
						SELECT 1 FROM json_each(tasks.deps) dep
						LEFT JOIN tasks parent ON parent.id = CAST(dep.value AS INTEGER)
						WHERE parent.id IS NULL OR parent.status != 'done'
					)
				  )
				  AND (backoff_until IS NULL OR backoff_until < $ts)
				  ${capacityFilter}
				ORDER BY priority DESC, id ASC
				LIMIT 1
			)
			RETURNING id, title, description
		`;
		this.claimUnlimitedStmt = this.db.prepare(claimSQL(""));
		this.claimStmt = this.db.prepare(
			claimSQL("AND (SELECT COUNT(*) FROM tasks WHERE status = 'running') < $cap"),
		);
		this.activeCountStmt = this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'running'");
		this.addStmt = this.db.prepare(
			"INSERT INTO tasks (title, description, priority, max_retries, deps) VALUES (?, ?, ?, ?, ?)",
		);
		this.getRetriesStmt = this.db.prepare("SELECT retries FROM tasks WHERE id = ?");
		this.hasPendingDependentsStmt = this.db.prepare(`
			SELECT 1 FROM tasks
			WHERE status = 'pending' AND deps IS NOT NULL AND deps != '[]' AND deps != ''
			LIMIT 1
		`);
		this.failBlockedDependentsStmt = this.db.prepare(`
			UPDATE tasks SET status = 'failed', error = COALESCE(error, 'dependency failed'), updated_at = datetime('now')
			WHERE status = 'pending'
			  AND deps IS NOT NULL AND deps != '[]' AND deps != ''
			  AND EXISTS (
				SELECT 1 FROM json_each(tasks.deps) dep
				JOIN tasks parent ON parent.id = CAST(dep.value AS INTEGER)
				WHERE parent.status IN ('failed', 'cancelled')
			  )
		`);
		this.setMetaStmt = this.db.prepare(
			"INSERT INTO swarm_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		);
		this.getMetaStmt = this.db.prepare("SELECT value FROM swarm_meta WHERE key = ?");
		this.heartbeatStmt = this.db.prepare(`
			UPDATE tasks SET claim_ts = $ts WHERE claim = $wid AND status = 'running'
		`);
		this.completeStmt = this.db.prepare(`
			UPDATE tasks SET status = 'done', result = $res, error = NULL, claim = NULL, claim_ts = NULL, updated_at = datetime('now')
			WHERE id = $id AND claim = $wid AND status = 'running'
		`);
		this.failStmt = this.db.prepare(`
			UPDATE tasks SET
				status = CASE WHEN retries + 1 >= max_retries THEN 'failed' ELSE 'pending' END,
				retries = retries + 1,
				claim = NULL, claim_ts = NULL,
				backoff_until = CASE WHEN retries + 1 >= max_retries THEN NULL ELSE $backoff END,
				result = $res, error = $err, updated_at = datetime('now')
			WHERE id = $id AND claim = $wid AND status = 'running'
			RETURNING status
		`);
		this.sweepUpdateStmt = this.db.prepare(`
			UPDATE tasks SET
				status = CASE WHEN retries + 1 >= max_retries THEN 'failed' ELSE 'pending' END,
				retries = retries + 1,
				claim = NULL, claim_ts = NULL,
				backoff_until = CASE WHEN retries + 1 >= max_retries THEN NULL ELSE $now + (1 << MIN(retries, 20)) * 30000 END,
				error = COALESCE(error, 'lease expired'), updated_at = datetime('now')
			WHERE status = 'running' AND claim_ts < $stale
			RETURNING status
		`);
		// A status-led index permits one covering index scan, rather than
		// evaluating four SUM(status = ...) expressions over every table row.
		this.statsStmt = this.db.prepare(`
			SELECT status, COUNT(*) AS count FROM tasks GROUP BY status
		`);
	}

	/** Yeni görev ekle; id döner. */
	add(title: string, description = "", priority = 0, maxRetries = 3, deps: number[] = []): number {
		if (!Array.isArray(deps) || deps.some(id => !Number.isInteger(id) || id < 1)) throw new Error("Invalid dependencies");
		const r = this.addStmt.run(title, description, priority, maxRetries, JSON.stringify([...new Set(deps)]));
		return Number(r.lastInsertRowid);
	}

	/** Bir task claim et; kuyruk boşsa null. */
	claim(workerId: string, maxActive = 0): ClaimedTask | null {
		if (!Number.isInteger(maxActive) || maxActive < 0) throw new Error("Invalid active task limit");
		// Only probe running capacity after the last guarded UPDATE found no
		// eligible task. Never reject a claim based on a stale cached count;
		// this read is advisory and the SQL UPDATE remains authoritative.
		if (maxActive > 0 && this.lastAtCapacity === maxActive) {
			const active = retryBusy(() => this.activeCountStmt.get()) as { count: number } | null;
			if (active && active.count >= maxActive) return null;
		}
		const row = retryBusy(() => {
			const params = { $wid: workerId, $ts: Date.now() };
			return maxActive === 0
				? this.claimUnlimitedStmt.get(params)
				: this.claimStmt.get({ ...params, $cap: maxActive });
		}) as { id: number; title: string; description: string } | null;
		this.lastAtCapacity = row ? 0 : maxActive;
		if (!row) return null;
		return { id: row.id, title: row.title, description: row.description };
	}

	/** Aktif claim'in heartbeat'i: claim_ts yenile. */
	heartbeat(workerId: string): void {
		this.heartbeatStmt.run({ $wid: workerId, $ts: Date.now() });
	}

	/** Task'ı tamamla (sadece claim sahibi). */
	complete(workerId: string, taskId: number, result: string): boolean {
		return this.completeStmt.run({ $wid: workerId, $id: taskId, $res: result.slice(0, 60_000) }).changes === 1;
	}

	/** Task'ı başarısız işaretle; retry backoff'lu pending'e döner. */
	fail(workerId: string, taskId: number, error: string, result?: string): void {
		// Persist the rejected report under the same ownership-checked transition.
		// Late failures cannot overwrite another attempt's completed evidence.
		const transition = this.failStmt.get({
			$wid: workerId,
			$id: taskId,
			$err: error.slice(0, 2000),
			$res: result?.slice(0, 60_000) ?? null,
			$backoff: Date.now() + Math.pow(2, this.getRetries(taskId)) * RETRY_BASE_MS,
		}) as { status: string } | null;
		// An ownership mismatch or retryable failure must not rescan every
		// dependency. Only a committed terminal failure can block descendants.
		if (transition?.status === "failed") this.failBlockedDependents();
	}

	private failBlockedDependents(): void {
		// The partial index avoids scanning queues with no pending DAG edges.
		if (!this.hasPendingDependentsStmt.get()) return;
		for (;;) {
			const result = this.failBlockedDependentsStmt.run();
			if (result.changes === 0) break;
		}
	}

	/** Task'ın güncel retry sayısı (backoff hesabı için). */
	private getRetries(taskId: number): number {
		const r = this.getRetriesStmt.get(taskId) as
			| { retries: number }
			| undefined;
		return r?.retries ?? 0;
	}

	/** Scheduler sweep: stale lease'leri geri al (backoff'lu pending/failed). */
	sweep(): { reclaimed: number; failed: number } {
		const now = Date.now();
		const rows = this.sweepUpdateStmt.all({ $stale: now - SWEEP_LEASE_MS, $now: now }) as Array<{ status: string }>;
		this.failBlockedDependents();
		return { reclaimed: rows.length, failed: rows.filter((row) => row.status === "failed").length };
	}

	setMeta(key: string, value: string): void {
		if (!/^[a-z0-9_.-]{1,64}$/i.test(key)) throw new Error("Invalid swarm metadata key");
		this.setMetaStmt.run(key, value.slice(0, 16_000));
	}

	getMeta(key: string): string | undefined {
		if (!/^[a-z0-9_.-]{1,64}$/i.test(key)) return undefined;
		const row = this.getMetaStmt.get(key) as { value: string } | undefined;
		return row?.value;
	}

	stats(): { pending: number; running: number; done: number; failed: number } {
		const counts = { pending: 0, running: 0, done: 0, failed: 0 };
		for (const row of this.statsStmt.all() as Array<{ status: string; count: number }>) {
			if (row.status === "pending" || row.status === "running" ||
				row.status === "done" || row.status === "failed") {
				counts[row.status] = row.count;
			}
		}
		return counts;
	}

	close(): void {
		this.db.close();
	}

	taskRecords(): SwarmTaskRecord[] {
		return this.db.prepare("SELECT id, title, description, status, error, deps FROM tasks ORDER BY id").all() as SwarmTaskRecord[];
	}

	requeueRunning(taskIds: number[]): number {
		const ids = [...new Set(taskIds)].filter(id => Number.isInteger(id) && id > 0);
		if (ids.length === 0) return 0;
		const placeholders = ids.map(() => "?").join(",");
		return this.db.prepare(`UPDATE tasks SET status = 'pending', claim = NULL, claim_ts = NULL, backoff_until = NULL, error = COALESCE(error, 'resumed after interrupted worker') WHERE status = 'running' AND id IN (${placeholders})`).run(...ids).changes;
	}

	results(): Array<{ id: number; title: string; status: string; result: string | null; error: string | null }> {
		return this.db.prepare("SELECT id, title, status, result, error FROM tasks ORDER BY id").all() as Array<{ id: number; title: string; status: string; result: string | null; error: string | null }>;
	}

	/** Completed immediate-dependency results for a task, so a downstream worker
	 *  sees what its prerequisites produced instead of only an ordering gate. */
	dependencyResults(taskId: number): Array<{ id: number; title: string; result: string }> {
		const row = this.db.prepare(`SELECT deps FROM tasks WHERE id = ?`).get(taskId) as { deps: string | null } | undefined;
		if (!row?.deps) return [];
		let ids: unknown;
		try { ids = JSON.parse(row.deps); } catch { return []; }
		if (!Array.isArray(ids)) return [];
		const valid = [...new Set(ids.filter((id): id is number => Number.isInteger(id) && (id as number) > 0))].slice(0, 8);
		if (valid.length === 0) return [];
		const placeholders = valid.map(() => "?").join(",");
		return this.db.prepare(
			`SELECT id, title, result FROM tasks WHERE id IN (${placeholders}) AND status = 'done' AND result IS NOT NULL ORDER BY id`,
		).all(...valid) as Array<{ id: number; title: string; result: string }>;
	}

	cancel(): void {
		this.db.prepare("UPDATE tasks SET status = 'cancelled', claim = NULL, claim_ts = NULL WHERE status IN ('pending', 'running')").run();
		this.failBlockedDependents();
	}

	/** Test yardımcıları: zaman kontrollü senaryolar için. */
	backdateClaim(taskId: number, claimTs: number): void {
		this.db.prepare(`UPDATE tasks SET claim_ts = ? WHERE id = ?`).run(claimTs, taskId);
	}

	backdateBackoff(taskId: number, until: number): void {
		this.db.prepare(`UPDATE tasks SET backoff_until = ? WHERE id = ?`).run(until, taskId);
	}
}
