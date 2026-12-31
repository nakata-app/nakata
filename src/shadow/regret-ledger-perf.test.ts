import { describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendRegret,
	ledgerDir,
	listRegretSessionMeta,
	listRegretSessions,
	queryRegretsByDomain,
	readRegrets,
	resolveLedgerPath,
	totalRegrets,
} from "./regret-ledger.ts";
import type { RegretEntry, ShadowDomain } from "./types.ts";

function makeEntry(
	sessionId: string,
	shadowId: string,
	domain: ShadowDomain,
	timestamp: string,
): RegretEntry {
	return {
		shadowId,
		sessionId,
		domain,
		timestamp,
		finding: `finding ${shadowId}`,
		confidence: 0.8,
		explorationReward: 0.7,
		tokensUsed: 100,
		killed: false,
		counterfactual: {
			description: `alt ${shadowId}`,
			domain,
			originalDecision: "keep",
			alternativeScenario: "change",
			context: {},
		},
		parentToolCall: { name: "bash", input: {} },
		divergencePath: [],
	};
}

describe("Regret ledger metadata scan, early-stop domain query, and stat-validated cache", () => {
	test("listRegretSessionMeta sorts by mtimeMs DESC and ignores invalid filenames and directories", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-meta-"));
		try {
			const dir = ledgerDir(home);
			mkdirSync(dir, { recursive: true });
			const p1 = join(dir, "older_session.jsonl");
			const p2 = join(dir, "newer_session.jsonl");
			writeFileSync(p1, `${JSON.stringify(makeEntry("older_session", "s1", "config", "2026-01-01T00:00:00.000Z"))}\n`);
			writeFileSync(p2, `${JSON.stringify(makeEntry("newer_session", "s2", "config", "2026-01-02T00:00:00.000Z"))}\n`);
			utimesSync(p1, new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T00:00:00.000Z"));
			utimesSync(p2, new Date("2026-01-02T00:00:00.000Z"), new Date("2026-01-02T00:00:00.000Z"));
			// Stray files and directories should be ignored safely
			writeFileSync(join(dir, "bad name.jsonl"), "{}\n");
			writeFileSync(join(dir, "notes.txt"), "ignore\n");
			mkdirSync(join(dir, "subdir.jsonl"), { recursive: true });

			const metas = listRegretSessionMeta(home);
			expect(metas.map((m) => m.sessionId)).toEqual(["newer_session", "older_session"]);
			expect(metas[0]!.size).toBeGreaterThan(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("queryRegretsByDomain stops early on newest sessions and skips corrupt JSONL tails", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-query-"));
		try {
			const dir = ledgerDir(home);
			mkdirSync(dir, { recursive: true });
			const base = Date.UTC(2026, 2, 1);
			for (let s = 0; s < 30; s++) {
				const sid = `sess_${s}`;
				const p = join(dir, `${sid}.jsonl`);
				const lines = [
					JSON.stringify(makeEntry(sid, `sh_${s}_a`, "pricing", new Date(base + s * 60_000).toISOString())),
					JSON.stringify(makeEntry(sid, `sh_${s}_b`, "config", new Date(base + s * 60_000 + 1000).toISOString())),
					'{"corrupt_partial_tail": true',
				];
				writeFileSync(p, `${lines.join("\n")}\n`);
				const t = new Date(base + s * 60_000);
				utimesSync(p, t, t);
			}

			const results = queryRegretsByDomain("pricing", 5, home);
			expect(results).toHaveLength(5);
			expect(results.map((r) => r.sessionId)).toEqual([
				"sess_29",
				"sess_28",
				"sess_27",
				"sess_26",
				"sess_25",
			]);
			expect(queryRegretsByDomain("pricing", 0, home)).toEqual([]);
			expect(queryRegretsByDomain("market", 5, home)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("stat-validated count cache invalidates on append, corrupt tail, and same-size atomic replacement", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-cache-"));
		try {
			const sid = "cache_sess";
			appendRegret(makeEntry(sid, "sh_1", "config", "2026-03-01T00:00:00.000Z"), home);
			expect(listRegretSessions(home)).toEqual([
				expect.objectContaining({ sessionId: sid, count: 1 }),
			]);
			expect(totalRegrets(home)).toBe(1);

			// 1. In-process appendRegret invalidates cache
			appendRegret(makeEntry(sid, "sh_2", "config", "2026-03-01T00:01:00.000Z"), home);
			expect(listRegretSessions(home)[0]?.count).toBe(2);

			// 2. Out-of-band append of corrupt partial tail changes size/mtime; count must stay 2
			const filePath = resolveLedgerPath(sid, home);
			appendFileSync(filePath, '{"broken_tail":', "utf8");
			expect(listRegretSessions(home)[0]?.count).toBe(2);
			expect(readRegrets(sid, home)).toHaveLength(2);

			// 3. Same-size atomic replacement (new inode + ctime, identical byte length and mtime!)
			//    Replace 2 valid lines + junk with 1 valid line + exact padding of corrupt text of equal byte size.
			const validLine = `${JSON.stringify(makeEntry(sid, "sh_9", "config", "2026-03-01T00:02:00.000Z"))}\n`;
			const originalRaw = Bun.file(filePath).size;
			const padLen = Math.max(0, originalRaw - Buffer.byteLength(validLine, "utf8") - 1);
			const replacement = `${validLine}${"x".repeat(padLen)}\n`;
			const tmpPath = `${filePath}.tmp`;
			writeFileSync(tmpPath, replacement, "utf8");
			// Preserve exact mtime to prove inode/ctime validation catches same-size atomic swaps
			const oldMtime = new Date(listRegretSessions(home)[0]!.mtimeMs);
			utimesSync(tmpPath, oldMtime, oldMtime);
			renameSync(tmpPath, filePath);

			expect(listRegretSessions(home)[0]?.count).toBe(1);
			expect(totalRegrets(home)).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("listRegretSessions respects limit option", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-limit-"));
		try {
			const base = Date.UTC(2026, 4, 1);
			for (let i = 0; i < 15; i++) {
				const sid = `s_${i}`;
				appendRegret(makeEntry(sid, `sh_${i}`, "pr", new Date(base + i * 1000).toISOString()), home);
				const p = resolveLedgerPath(sid, home);
				const t = new Date(base + i * 1000);
				utimesSync(p, t, t);
			}
			const top5 = listRegretSessions(home, { limit: 5 });
			expect(top5).toHaveLength(5);
			expect(top5.map((s) => s.sessionId)).toEqual(["s_14", "s_13", "s_12", "s_11", "s_10"]);
			expect(listRegretSessions(home, { limit: 0 })).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("/shadow status, history, and report compute accurate totals from a single scan", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-cmd-"));
		try {
			appendRegret(makeEntry("s_alpha", "sh_1", "config", "2026-05-01T00:00:00.000Z"), home);
			appendRegret(makeEntry("s_alpha", "sh_2", "pricing", "2026-05-01T00:01:00.000Z"), home);
			appendRegret(makeEntry("s_beta", "sh_3", "config", "2026-05-02T00:00:00.000Z"), home);
			// Append corrupt tail to ensure status/history counts exclude unparseable lines
			appendFileSync(resolveLedgerPath("s_beta", home), '{"partial":', "utf8");

			const cmdModule = JSON.stringify(new URL("../commands/builtin/shadow.ts", import.meta.url).pathname);
			const script = `
				const { shadowCommand } = await import(${cmdModule});
				const ctx = { sessionId: "s_alpha", settings: {} };
				const status = await shadowCommand.execute({ raw: "/shadow status", args: ["status"] }, ctx);
				const history = await shadowCommand.execute({ raw: "/shadow history", args: ["history"] }, ctx);
				const report = await shadowCommand.execute({ raw: "/shadow report", args: ["report"] }, ctx);
				console.log(JSON.stringify({ status: status.content, history: history.content, report: report.content }));
			`;
			const res = Bun.spawnSync({
				cmd: [process.execPath, "-e", script],
				env: { ...process.env, HOME: home },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(res.exitCode, res.stderr.toString()).toBe(0);
			const out = JSON.parse(res.stdout.toString().trim()) as {
				status: string;
				history: string;
				report: string;
			};
			expect(out.status).toContain("3 findings across 2 sessions (2 current)");
			expect(out.history).toContain("s_alpha  2 finding(s)");
			expect(out.history).toContain("s_beta  1 finding(s)");
			expect(out.report).toContain("3 simulations inspected");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("unreadable or deleted files during queryRegretsByDomain/listRegretSessions do not poison sessionCountCache", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-race-"));
		try {
			const sid = "sess_unreadable";
			appendRegret(makeEntry(sid, "sh_1", "config", "2026-06-01T00:00:00.000Z"), home);
			appendRegret(makeEntry(sid, "sh_2", "config", "2026-06-01T00:01:00.000Z"), home);
			const filePath = resolveLedgerPath(sid, home);

			// 1. Make file unreadable (statSync succeeds, openSync fails with EACCES)
			chmodSync(filePath, 0o000);
			const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
			if (!isRoot) {
				expect(queryRegretsByDomain("config", 10, home)).toEqual([]);
				expect(listRegretSessions(home)).toEqual([
					expect.objectContaining({ sessionId: sid, count: 0 }),
				]);
			}
			// Restore readability — cache must not retain poisoned 0 count
			chmodSync(filePath, 0o644);
			expect(listRegretSessions(home)).toEqual([
				expect.objectContaining({ sessionId: sid, count: 2 }),
			]);
			expect(totalRegrets(home)).toBe(2);
			expect(queryRegretsByDomain("config", 10, home)).toHaveLength(2);

			// 2. Concurrent unlink + recreate with identical mtime/size must reflect recreated contents, never stale 0
			unlinkSync(filePath);
			expect(queryRegretsByDomain("config", 10, home)).toEqual([]);
			expect(listRegretSessions(home)).toEqual([]);
			expect(totalRegrets(home)).toBe(0);

			appendRegret(makeEntry(sid, "sh_3", "config", "2026-06-01T00:02:00.000Z"), home);
			expect(listRegretSessions(home)).toEqual([
				expect.objectContaining({ sessionId: sid, count: 1 }),
			]);
			expect(totalRegrets(home)).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("queryRegretsByDomain binds cached count to the fd's exact fstat even under concurrent append", () => {
		const home = mkdtempSync(join(tmpdir(), "regret-concurrent-"));
		try {
			const sid = "sess_concurrent";
			appendRegret(makeEntry(sid, "sh_1", "config", "2026-06-02T00:00:00.000Z"), home);
			const filePath = resolveLedgerPath(sid, home);
			const line2 = `${JSON.stringify(makeEntry(sid, "sh_2", "config", "2026-06-02T00:01:00.000Z"))}\n`;

			// Prime cache via queryRegretsByDomain
			expect(queryRegretsByDomain("config", 10, home)).toHaveLength(1);
			expect(totalRegrets(home)).toBe(1);

			// Append out-of-band (bypassing appendRegret cache delete), then query again
			appendFileSync(filePath, line2, "utf8");
			expect(queryRegretsByDomain("config", 10, home)).toHaveLength(2);
			// listRegretSessions must see updated fd count (2), not stale count (1)
			expect(listRegretSessions(home)).toEqual([
				expect.objectContaining({ sessionId: sid, count: 2 }),
			]);
			expect(totalRegrets(home)).toBe(2);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
