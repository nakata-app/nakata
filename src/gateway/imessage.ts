// Personal iMessage daemon. Polls the local Messages chat.db for new inbound
// messages and routes allow-listed senders through GatewayCore.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { GatewayCore } from "./core.ts";
import type { IMessageConfig } from "./types.ts";
import { controlCommand } from "./control-command.ts";
import { loadPaused, savePaused } from "./whatsapp-util.ts";
import { boundedText, exactHandle, gatewayPath, MAX_COMMAND_BYTES, nonNegativeInteger } from "./security.ts";

const DEFAULT_POLL_MS = 3000;

export interface IMessageDeps {
	log?: (message: string) => void;
	pollMs?: number;
	/** Injectable sender for tests; production uses osascript. */
	send?: (to: string, text: string) => Promise<void>;
	/** Injectable poller for tests; production reads chat.db. */
	poll?: (sinceRowid: number) => Promise<InboundIMessage[]>;
	/** Injectable initial cursor. Production reads MAX(ROWID) once so old history
	 * is skipped without leaving the live cursor stuck at zero. */
	initialCursor?: () => Promise<number>;
	/** Where the paused-sender set persists across restarts. */
	pausedPath?: string;
}

export interface InboundIMessage {
	rowid: number;
	text: string;
	handle: string;
	isFromMe: boolean;
}

const POLL_SQL = `
	SELECT m.ROWID AS rowid, m.text AS text, h.id AS handle, m.is_from_me AS isFromMe
	FROM message m
	LEFT JOIN handle h ON m.handle_id = h.ROWID
	WHERE m.ROWID > ?
	  AND m.is_from_me = 0
	  AND m.service = 'iMessage'
	  AND m.text IS NOT NULL
	  AND length(CAST(m.text AS BLOB)) <= 100000
	  AND length(h.id) <= 254
	  AND m.is_system_message = 0
	  AND m.item_type = 0
	ORDER BY m.ROWID ASC
	LIMIT 50
`;

async function defaultSend(to: string, text: string): Promise<void> {
	if (!exactHandle(to) || !boundedText(text)) throw new Error("invalid iMessage payload");
	const script = `tell application "Messages"\n  send ${JSON.stringify(text)} to buddy ${JSON.stringify(to)}\nend tell`;
	const res = spawnSync("osascript", ["-e", script], { encoding: "utf8", timeout: 10000, maxBuffer: 65536, killSignal: "SIGKILL" });
	if (res.error || res.status !== 0) {
		throw new Error(
			`osascript send failed (${res.status}): ${res.stderr?.trim() || res.stdout?.trim() || "unknown"}`,
		);
	}
}

// Run the native read-only SQLite CLI in a bounded child. A busy_timeout
// alone cannot bound execution of an expensive/corrupt database query.
function queryReadonlyDb(dbPath: string, sql: string): unknown[] {
 if (!dbPath || !boundedText(dbPath, 4096)) throw new Error("invalid iMessage database path");
 const target = gatewayPath(dbPath);
 if (!lstatSync(target).isFile()) throw new Error("invalid iMessage database file");
 const result = spawnSync("/usr/bin/sqlite3", [
  "-batch", "-readonly", "-json", "-init", "/dev/null", "-cmd", ".timeout 5000", target, sql,
 ], { encoding: "utf8", timeout: 10000, maxBuffer: 8_000_000, killSignal: "SIGKILL" });
 if (result.error || result.status !== 0) throw new Error("iMessage database query failed");
 const parsed: unknown = result.stdout.trim() ? JSON.parse(result.stdout) : [];
 if (!Array.isArray(parsed) || parsed.length > 50) throw new Error("invalid iMessage database result");
 return parsed;
}

async function defaultInitialCursor(dbPath: string): Promise<number> {
 const rows = queryReadonlyDb(dbPath, "SELECT MAX(ROWID) AS m FROM message");
 if (rows.length !== 1 || !rows[0] || typeof rows[0] !== "object" || !("m" in rows[0])) throw new Error("invalid iMessage initial result");
 const value = rows[0].m === null ? 0 : rows[0].m;
 if (!nonNegativeInteger(value)) throw new Error("chat.db returned an invalid initial ROWID");
 return value;
}

async function defaultPoll(dbPath: string, sinceRowid: number): Promise<InboundIMessage[]> {
 if (!nonNegativeInteger(sinceRowid)) throw new Error("invalid iMessage cursor");
 const rows = queryReadonlyDb(dbPath, POLL_SQL.replace("?", String(sinceRowid)));
 return rows.flatMap((raw) => {
  if (!raw || typeof raw !== "object") return [];
  const row = raw as Record<string, unknown>;
  if (!nonNegativeInteger(row.rowid) || typeof row.text !== "string" || typeof row.handle !== "string" ||
      (row.isFromMe !== 0 && row.isFromMe !== 1)) return [];
  return [{ rowid: row.rowid, text: row.text, handle: row.handle, isFromMe: row.isFromMe === 1 }];
 });
}

async function boundedPoll<T>(run: () => Promise<T>): Promise<T> {
 let timer: ReturnType<typeof setTimeout> | undefined;
 try {
  return await Promise.race([run(), new Promise<never>((_, reject) => {
   timer = setTimeout(() => reject(new Error("iMessage poll timeout")), 10000);
  })]);
 } finally { if (timer) clearTimeout(timer); }
}

/** Run the iMessage daemon. */
export async function runIMessage(
	core: GatewayCore,
	config: IMessageConfig,
	deps: IMessageDeps = {},
): Promise<{ stop: () => void }> {
	const log = deps.log ?? (() => {});
	const pollMs = deps.pollMs ?? config.pollMs ?? DEFAULT_POLL_MS;
	if (!Number.isSafeInteger(pollMs) || pollMs < 500 || pollMs > 2_147_483_647) {
		throw new Error("iMessage poll interval must be an integer >= 500ms");
	}
	if (!Array.isArray(config.allowFrom)) throw new Error("invalid iMessage allowFrom");
	const handles = config.allowFrom.map(exactHandle);
	if (handles.some((handle) => handle === null)) throw new Error("invalid iMessage allowFrom handle");
	const allow = new Set(handles);
	if (allow.size === 0) throw new Error("iMessage allowFrom must not be empty");
	const pausedPath =
		deps.pausedPath ??
		join(runtimeHome(), ".svelka", `imessage-paused-${config.profile}.json`);
	const paused = loadPaused(pausedPath);
	if ([...paused].some((handle) => exactHandle(handle) !== handle)) throw new Error("invalid paused handle");
	const send = deps.send ?? defaultSend;
	const dbPath =
		config.dbPath ?? join(homedir(), "Library", "Messages", "chat.db");
	const poll = deps.poll ?? ((since: number) => defaultPoll(dbPath, since));

	// Injected pollers are test/custom sources and retain the old start-at-zero
	// contract. Production chat.db instead snapshots the current high-water mark
	// once, which skips history while still allowing subsequent messages through.
	let lastRowid = deps.poll
		? deps.initialCursor
			? await boundedPoll(deps.initialCursor)
			: 0
		: await boundedPoll(deps.initialCursor ?? (() => defaultInitialCursor(dbPath)));
	if (!Number.isSafeInteger(lastRowid) || lastRowid < 0) {
		throw new Error("iMessage initial cursor must be a non-negative safe integer");
	}

	let stopped = false;
	let timer: ReturnType<typeof setInterval> | null = null;
	let ticking = false;
	let pollPending = false;

	const tick = async (): Promise<void> => {
		if (stopped || ticking || pollPending) return;
		ticking = true;
		try {
			let batch: InboundIMessage[];
			try {
				batch = await boundedPoll(() => {
					pollPending = true;
					const pending = Promise.resolve().then(() => poll(lastRowid));
					void pending.then(() => { pollPending = false; }, () => { pollPending = false; });
					return pending;
				});
				if (!Array.isArray(batch) || batch.length > 50) throw new Error("invalid iMessage poll batch");
			} catch (err) {
				log(
					`imessage: poll failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				return;
			}
			for (const msg of batch) {
				if (stopped) break;
				if (!msg || typeof msg !== "object") continue;
				if (
					!Number.isSafeInteger(msg.rowid) ||
					msg.rowid <= lastRowid
				) {
					log("imessage: ignored malformed/out-of-order poll row");
					continue;
				}
				lastRowid = msg.rowid;
				if (!boundedText(msg.text, MAX_COMMAND_BYTES) || typeof msg.isFromMe !== "boolean" || msg.isFromMe) continue;
				const sender = exactHandle(msg.handle);
				if (!sender) continue;
				if (!allow.has(sender)) continue;
				const cmd = controlCommand(msg.text);
				if (cmd) {
					if (cmd === "pause") paused.add(sender);
					else paused.delete(sender);
					if (!savePaused(pausedPath, paused)) {
						paused.add(sender);
						log("imessage: pause persistence failed; sender stays paused");
					}
					log(`imessage: ${cmd} for ${sender}`);
					continue;
				}
				if (paused.has(sender)) continue;
				try {
					const response = await core.handle({
						channel: "imessage",
						conversationId: sender,
						requestId: String(msg.rowid),
						profile: config.profile,
						text: msg.text,
					});
					if (response.ok && boundedText(response.result) && response.result.trim() && !config.readOnly && !stopped) {
						await send(sender, response.result);
					} else if (!response.ok) {
						log(
							`imessage: turn failed for ${sender}: ${response.error ?? "unknown"}`,
						);
					}
				} catch (err) {
					log(
						`imessage: dispatch error: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} finally {
			ticking = false;
		}
	};

	// Complete one live poll before scheduling recurring ticks. This makes
	// startup deterministic and prevents the interval racing the first cycle.
	await tick();
	timer = setInterval(() => void tick(), pollMs);
	(timer as unknown as { unref?: () => void }).unref?.();

	log(
		`imessage: started for profile '${config.profile}' (${allow.size} allowed senders, poll ${pollMs}ms${config.readOnly ? ", read-only" : ""})`,
	);

	return {
		stop: () => {
			stopped = true;
			if (timer) clearInterval(timer);
			timer = null;
			log("imessage: stopped");
		},
	};
}
