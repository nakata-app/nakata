// Durable send-side outbox. Signed/encrypted Wire envelopes are journaled
// before the first network attempt and replayed byte-for-byte after restart.
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { WIRE_BIN, getActiveWireSession } from "./wire.ts";
import { resolveWireRelay, toHttpRelay } from "./wire-relay-config.ts";
import { completeDeliveredReply } from "./wire-message-ledger.ts";
import { assertWireStorePathsSafe, wireStorageKey } from "./wire-store-path.ts";

/** Sender-side durable lifecycle states. */
export type OutboxState =
	| "created"
	| "queued"
	| "transport_delivered"
	| "rejected"
	| "terminal_failure"
	| "cancelled";

export interface OutboxRecord {
	id: string;
	/** Relay tekrar engellemesi zarf id'sini, yanıt korelasyonu iç mesaj id'sini kullanır. */
	messageId?: string;
	from: string;
	to: string;
	msgType: string;
	relay: string;
	envelope: string; // the exact signed JSON body posted to /send
	state: OutboxState;
	attempts: number;
	createdAt: number;
	updatedAt: number;
	lastError?: string;
	replyTo?: string;
	completesReply?: boolean;
}

const OUTBOX_STATES = new Set<OutboxState>([
	"created",
	"queued",
	"transport_delivered",
	"rejected",
	"terminal_failure",
	"cancelled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Treat persisted outbox JSON as untrusted input. Recovery may turn `relay`
 * and `envelope` back into a network request, so malformed/cross-boundary
 * records must fail closed before they can enter the unresolved queue.
 */
function parsePersistedRecord(
	value: unknown,
	expectedId?: string,
	expectedFileName?: string,
): OutboxRecord | null {
	if (!isRecord(value)) return null;
	if (!isNonEmptyString(value.id)) return null;
	if (!isNonEmptyString(value.from)) return null;
	if (!isNonEmptyString(value.to)) return null;
	if (!isNonEmptyString(value.msgType)) return null;
	if (!isNonEmptyString(value.relay)) return null;
	if (!isNonEmptyString(value.envelope)) return null;
	if (typeof value.state !== "string" || !OUTBOX_STATES.has(value.state as OutboxState)) return null;
	if (!isNonNegativeFiniteNumber(value.attempts) || !Number.isInteger(value.attempts)) return null;
	if (!isNonNegativeFiniteNumber(value.createdAt)) return null;
	if (!isNonNegativeFiniteNumber(value.updatedAt)) return null;
	if (value.messageId !== undefined && !isNonEmptyString(value.messageId)) return null;
	if (value.lastError !== undefined && typeof value.lastError !== "string") return null;
	if (value.replyTo !== undefined && !isNonEmptyString(value.replyTo)) return null;
	if (value.completesReply !== undefined && typeof value.completesReply !== "boolean") return null;
	if (value.completesReply === true && (value.msgType !== "reply" || !isNonEmptyString(value.replyTo))) return null;
	if (expectedId !== undefined && value.id !== expectedId) return null;
	if (expectedFileName !== undefined && expectedFileName !== `${wireStorageKey(value.id)}.json`) return null;

	let canonicalRelay: string;
	try {
		canonicalRelay = toHttpRelay(value.relay);
	} catch {
		return null;
	}
	// Records written by this module are already in canonical HTTP(S) form.
	// Reject a disk-edited alternative representation instead of silently
	// turning persisted bytes into a different request target at recovery time.
	if (canonicalRelay !== value.relay) return null;

	let envelope: unknown;
	try {
		envelope = JSON.parse(value.envelope);
	} catch {
		return null;
	}
	if (!isRecord(envelope)) return null;
	if (!isNonEmptyString(envelope.id) || envelope.id !== value.id) return null;
	if (!isNonEmptyString(envelope.from) || envelope.from !== value.from) return null;
	if (!isNonEmptyString(envelope.to) || envelope.to !== value.to) return null;

	return value as unknown as OutboxRecord;
}

function svelkaDir(home: string): string {
	return resolveNakataStateDir(home);
}
function outboxDir(home: string): string {
	return join(svelkaDir(home), "wire-outbox");
}

function recordPath(home: string, id: string): string {
	return join(outboxDir(home), `${wireStorageKey(id)}.json`);
}

function assertOutboxPathSafe(home: string, path: string): void {
	assertWireStorePathsSafe("wire outbox", svelkaDir(home), outboxDir(home), dirname(path), path);
}

function ensureOutboxDirectory(home: string): void {
	const dir = outboxDir(home);
	assertOutboxPathSafe(home, dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertOutboxPathSafe(home, dir);
}

/** Only writes create the outbox directory; reads stay side-effect free. */
function writeRecord(home: string, record: OutboxRecord): void {
	ensureOutboxDirectory(home);
	const path = recordPath(home, record.id);
	assertOutboxPathSafe(home, path);
	const tmp = `${path}.tmp.${randomUUID()}`;
	try {
		writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		assertOutboxPathSafe(home, path);
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw error;
	}
}

function readRecord(home: string, id: string): OutboxRecord | null {
	const path = recordPath(home, id);
	assertOutboxPathSafe(home, path);
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsePersistedRecord(parsed, id, `${wireStorageKey(id)}.json`);
	} catch {
		return null;
	}
}

/** List every valid unresolved (non-terminal) record on disk, oldest first. */
export function listUnresolvedOutbox(home: string = runtimeHome()): OutboxRecord[] {
	const dir = outboxDir(home);
	assertOutboxPathSafe(home, dir);
	if (!existsSync(dir)) return [];
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json") && !name.endsWith(".tmp"));
	} catch {
		return [];
	}
	const records: OutboxRecord[] = [];
	for (const name of names) {
		try {
			const path = join(dir, name);
			assertOutboxPathSafe(home, path);
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			const record = parsePersistedRecord(parsed, undefined, name);
			if (!record) continue;
			if (
				record.state === "created" ||
				record.state === "queued" ||
				(record.state === "transport_delivered" && record.completesReply === true)
			) {
				records.push(record);
			}
		} catch {
			/* corrupt or unsafe record: skip rather than crash recovery */
		}
	}
	return records.sort((a, b) => a.createdAt - b.createdAt);
}

/** Terminal states are removed from the journal; nothing to resume. */
function isTerminal(state: OutboxState): boolean {
	return (
		state === "transport_delivered" ||
		state === "rejected" ||
		state === "terminal_failure" ||
		state === "cancelled"
	);
}

export interface DurableSendArgs {
	from: string;
	to: string;
	message: string;
	msgType?: "ask" | "delegate" | "reply" | "share";
	shareType?: string;
	replyTo?: string;
	/** Semantic reply state (`--reply-status`): lets the asker tell an immediate ack from the final answer. */
	replyStatus?: "acknowledged" | "completed" | "failed";
	relay?: string;
	home?: string;
	/** Network timeout per attempt, ms. Default 8000. */
	timeoutMs?: number;
	/** Max POST attempts before giving up. Default 4. */
	maxAttempts?: number;
	/** Override the Wire binary path for the --emit-only capture and `post` delivery (tests only). */
	wireBin?: string;
	/** Override HOME for the `wire send --emit-only` capture subprocess. */
	identityHome?: string;
}

export interface DurableSendResult {
	id: string;
	state: OutboxState;
	delivery?: string;
	attempts: number;
	error?: string;
}

const postCapability = new Map<string, boolean>();

/**
 * Bu wire ikilisi `post` alt komutunu sunuyor mu? Yerel Unix-socket CLI sunar
 * (zarf stdin'den, sonuç stdout'tan); native Rust ikilisi sunmaz. Kararı stderr
 * metnine bakarak değil, `--help` probuyla veriyoruz: ikili başına bir kez
 * ölçülür, böylece her teslim denemesinde alt süreç maliyeti doğmaz.
 */
function wireSupportsPost(wireBin: string): boolean {
	const cached = postCapability.get(wireBin);
	if (cached !== undefined) return cached;
	let supported = false;
	try {
		execFileSync(wireBin, ["post", "--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1500 });
		supported = true;
	} catch {
		supported = false;
	}
	postCapability.set(wireBin, supported);
	return supported;
}

/**
 * Zarfı relay'e teslim eder. İki sözleşme var:
 *  - `post` alt komutu olan wire (yerel Unix-socket CLI ve testlerin sahte ikilisi):
 *    zarf stdin'den verilir, sonuç stdout'tan okunur.
 *  - `post`'u tanımayan native wire: relay'in kendi HTTP yüzeyi kullanılır,
 *    `POST {relay}/send` (wire/tests/wire_lifecycle_e2e.rs sözleşmesi: 200 kabul,
 *    409 replay).
 * Native ikilide `post` olmadığı için eskiden her kayıt sonsuza kadar "queued"
 * kalıyordu; smoke-wire-lifecycle-runtime bunu yakaladı.
 */
async function postEnvelope(
	wireBin: string,
	relay: string,
	envelope: string,
	timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: string }> {
	if (wireSupportsPost(wireBin)) {
		try {
			const body = execFileSync(wireBin, ["post"], { input: envelope, encoding: "utf8", timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"] });
			return { ok: true, status: 200, body };
		} catch (error) {
			const body = String((error as { stdout?: string }).stdout ?? "").trim();
			if (!body) return { ok: false, status: 0, body: (error as Error).message };
			let retryable = true;
			try { retryable = (JSON.parse(body) as { retryable?: boolean }).retryable !== false; } catch { /* plain text body */ }
			return { ok: false, status: retryable ? 503 : 400, body };
		}
	}
	try {
		const response = await fetch(`${relay.replace(/\/+$/, "")}/send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: envelope,
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "error",
			cache: "no-store",
		});
		return {
			ok: response.ok,
			status: response.status,
			body: (await response.text()).trim(),
		};
	} catch (error) {
		return { ok: false, status: 0, body: String(error) };
	}
}
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

/** Journal the captured signed envelope before its first POST. */
export async function sendDurable(args: DurableSendArgs): Promise<DurableSendResult> {
	const home = args.home ?? runtimeHome();
	const relay = resolveWireRelay(args.relay);
	const httpRelay = toHttpRelay(relay);
	const timeoutMs = args.timeoutMs ?? 8000;
	const maxAttempts = args.maxAttempts ?? 4;
	const msgType = args.msgType ?? "ask";
	const wireBin = args.wireBin ?? WIRE_BIN;

	const captureArgs = [
		"send",
		"--relay",
		httpRelay,
		"--from",
		args.from,
		"--to",
		args.to,
		"--msg-type",
		msgType,
		"--message",
		args.message,
		"--emit-only",
		"--json",
	];
	if (msgType === "share" && args.shareType) captureArgs.push("--share-type", args.shareType);
	if (msgType === "reply" && args.replyTo) captureArgs.push("--reply-to", args.replyTo);
	if (msgType === "reply" && args.replyStatus) captureArgs.push("--reply-status", args.replyStatus);

	let envelope: string;
	try {
		envelope = execFileSync(wireBin, captureArgs, {
			encoding: "utf8",
			timeout: timeoutMs,
			maxBuffer: 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
			...(args.identityHome ? { env: { ...process.env, HOME: args.identityHome } } : {}),
		}).trim();
	} catch (err) {
		return { id: "", state: "terminal_failure", attempts: 0, error: String(err) };
	}

	let id: string;
	let messageId: string | undefined;
	try {
		const captured = JSON.parse(envelope);
		if (captured.envelope && typeof captured.message_id === "string") {
			messageId = captured.message_id;
			envelope = JSON.stringify(captured.envelope);
			id = captured.envelope.id ?? "";
		} else {
			id = captured.id ?? "";
		}
	} catch {
		id = "";
	}
	if (!id) {
		return { id: "", state: "terminal_failure", attempts: 0, error: "envelope had no message id" };
	}

	const record: OutboxRecord = {
		id,
		messageId,
		from: args.from,
		to: args.to,
		msgType,
		replyTo: args.replyTo,
		completesReply:
			msgType === "reply" &&
			!!args.replyTo &&
			!!args.message.trim() &&
			args.message.trim() !== "Received. I'm checking this now.",
		relay: httpRelay,
		envelope,
		state: "created",
		attempts: 0,
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
	writeRecord(home, record);

	return attemptDelivery(home, record, maxAttempts, timeoutMs, wireBin);
}

/** Bounded exponential backoff between attempts, capped at 4s. */
function backoffMs(attempt: number): number {
	return Math.min(250 * 2 ** attempt, 4000);
}

async function attemptDelivery(
	home: string,
	record: OutboxRecord,
	maxAttempts: number,
	timeoutMs: number,
	wireBin: string = WIRE_BIN,
): Promise<DurableSendResult> {
	let last = record;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		last = { ...last, attempts: last.attempts + 1, updatedAt: Date.now() };
		writeRecord(home, last);
		try {
			const res = await postEnvelope(wireBin, last.relay, last.envelope, timeoutMs);
			if (res.ok) {
				let delivery: string | undefined;
				try {
					delivery = (JSON.parse(res.body) as { delivery?: string }).delivery;
				} catch {
					/* legacy relay response shape */
				}
				last = { ...last, state: "transport_delivered", updatedAt: Date.now() };
				writeRecord(home, last);
				finishReplyRecord(home, last);
				removeResolvedRecord(home, last.id);
				return {
					id: last.messageId ?? last.id,
					state: "transport_delivered",
					delivery,
					attempts: last.attempts,
				};
			}
			if (res.status === 409) {
				last = { ...last, state: "transport_delivered", updatedAt: Date.now() };
				writeRecord(home, last);
				finishReplyRecord(home, last);
				removeResolvedRecord(home, last.id);
				return {
					id: last.messageId ?? last.id,
					state: "transport_delivered",
					delivery: "dispatched",
					attempts: last.attempts,
				};
			}
			if (res.status === 401 || res.status === 403 || res.status === 400) {
				last = {
					...last,
					state: "rejected",
					lastError: `relay rejected (${res.status}): ${res.body}`,
					updatedAt: Date.now(),
				};
				writeRecord(home, last);
				return {
					id: last.messageId ?? last.id,
					state: "rejected",
					attempts: last.attempts,
					error: last.lastError,
				};
			}
			last = {
				...last,
				state: "queued",
				lastError: `relay error (${res.status}): ${res.body}`,
				updatedAt: Date.now(),
			};
			writeRecord(home, last);
			if (!RETRYABLE_STATUSES.has(res.status) && res.status !== 0) {
				return {
					id: last.messageId ?? last.id,
					state: "queued",
					attempts: last.attempts,
					error: last.lastError,
				};
			}
		} catch (err) {
			last = {
				...last,
				state: "queued",
				lastError: `network error: ${String(err)}`,
				updatedAt: Date.now(),
			};
			writeRecord(home, last);
		}
		if (attempt < maxAttempts - 1) {
			await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
		}
	}
	return {
		id: last.messageId ?? last.id,
		state: "queued",
		attempts: last.attempts,
		error: last.lastError,
	};
}

function finishReplyRecord(home: string, record: OutboxRecord): void {
	if (record.completesReply && record.replyTo) {
		completeDeliveredReply(record.replyTo, record.from, record.to, home);
	}
}

function removeResolvedRecord(home: string, id: string): void {
	try {
		const path = recordPath(home, id);
		assertOutboxPathSafe(home, path);
		rmSync(path);
	} catch {
		/* already gone / never existed under a different home / unsafe: not fatal */
	}
}

/**
 * Replay valid unresolved records only to the relay that is authoritative for
 * this recovery process. A disk-edited canonical URL cannot redirect a
 * restart POST; records for another legitimate custom relay remain queued
 * until a process configured for that relay resumes them.
 */
export async function resumeUnresolvedOutbox(
	home: string = runtimeHome(),
	opts?: { maxAttempts?: number; timeoutMs?: number; relay?: string; wireBin?: string },
): Promise<DurableSendResult[]> {
	const expectedRelay = toHttpRelay(resolveWireRelay(opts?.relay ?? getActiveWireSession()?.relay));
	const pending = listUnresolvedOutbox(home);
	const results: DurableSendResult[] = [];
	for (const record of pending) {
		if (record.relay !== expectedRelay) continue;
		if (record.state === "transport_delivered") {
			finishReplyRecord(home, record);
			removeResolvedRecord(home, record.id);
			results.push({
				id: record.messageId ?? record.id,
				state: record.state,
				attempts: record.attempts,
			});
			continue;
		}
		results.push(
			await attemptDelivery(
				home,
				record,
				opts?.maxAttempts ?? 4,
				opts?.timeoutMs ?? 8000,
				opts?.wireBin,
			),
		);
	}
	return results;
}

/** Read one validated outbox record's current state (observability/tests). */
export function readOutboxRecord(id: string, home: string = runtimeHome()): OutboxRecord | null {
	return readRecord(home, id);
}

/** True when every valid record in the journal is terminal. */
export function outboxIsEmpty(home: string = runtimeHome()): boolean {
	return listUnresolvedOutbox(home).length === 0;
}

export { isTerminal as outboxStateIsTerminal };
