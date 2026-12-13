/**
 * WhatsApp image-gen credit + ban layer.
 *
 * Authorization/budget state is strict: a missing file means first run, but an
 * existing malformed file is rejected instead of silently resetting bans or
 * usage counters.
 */
import { exactChatJid, MAX_STATE_BYTES, missingGatewayFile, nonNegativeInteger, readGatewayFile, safeJson } from "./security.ts";
import { saveJsonBestEffort } from "./whatsapp-util.ts";

export const DEFAULT_IMAGE_DAILY_LIMIT = 10;

export interface CreditLedger {
	banned: Set<string>;
	/** jid → paid renders used on `day` (local YYYY-MM-DD). */
	usage: Map<string, { day: string; used: number }>;
}

export type SpendResult =
	| { ok: true; remaining: number }
	| { ok: false; reason: "banned" | "limit" };

interface LedgerFile {
	banned?: unknown;
	usage?: unknown;
}

function validDay(value: unknown): value is string {
 if (typeof value !== "string" || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
 const time = Date.parse(value + "T00:00:00Z");
 return Number.isFinite(time) && time >= 0 && new Date(time).toISOString().slice(0, 10) === value;
}

function emptyLedger(): CreditLedger {
	return { banned: new Set(), usage: new Map() };
}

/** Load the ledger. Missing = first run; malformed existing state throws so a
 * damaged/tampered file cannot unban a chat or reset paid-render counters. */
export function loadLedger(path: string): CreditLedger {
	let parsed: unknown;
	try {
		parsed = safeJson(readGatewayFile(path, MAX_STATE_BYTES).text);
	} catch (err) {
		if (missingGatewayFile(err)) return emptyLedger();
		throw new Error(
			`cannot parse WhatsApp credit ledger ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`WhatsApp credit ledger ${path} must be a JSON object`);
	}
	const raw = parsed as LedgerFile;
	if (!Array.isArray(raw.banned) || !raw.banned.every((value) => exactChatJid(value))) {
		throw new Error(`WhatsApp credit ledger ${path} has invalid banned list`);
	}
	if (!raw.usage || typeof raw.usage !== "object" || Array.isArray(raw.usage)) {
		throw new Error(`WhatsApp credit ledger ${path} has invalid usage map`);
	}
	const banned = new Set(raw.banned as string[]);
	const usage = new Map<string, { day: string; used: number }>();
	for (const [jid, value] of Object.entries(raw.usage as Record<string, unknown>)) {
		if (!exactChatJid(jid) || !value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`WhatsApp credit ledger ${path} has invalid usage.${jid}`);
		}
		const row = value as { day?: unknown; used?: unknown };
		if (
			typeof row.day !== "string" ||
			!validDay(row.day) ||
			!Number.isSafeInteger(row.used) ||
			Number(row.used) < 0
		) {
			throw new Error(`WhatsApp credit ledger ${path} has invalid usage.${jid}`);
		}
		usage.set(jid, { day: row.day, used: Number(row.used) });
	}
	return { banned, usage };
}

/** Persist the ledger. Returns false if durable replacement fails. */
export function saveLedger(path: string, ledger: CreditLedger): boolean {
	if ([...ledger.banned].some((jid) => !exactChatJid(jid))) return false;
	const usage: Record<string, { day: string; used: number }> = Object.create(null);
	for (const [jid, value] of ledger.usage) {
		if (!exactChatJid(jid) || !validDay(value.day) || !nonNegativeInteger(value.used)) return false;
		usage[jid] = value;
	}
	return saveJsonBestEffort(path, { banned: [...ledger.banned], usage });
}

/** Local date (YYYY-MM-DD) for daily rollover. Injectable for tests. */
export function localDay(now: Date = new Date()): string {
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	const d = String(now.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

const BAN_CMDS = new Set(["ban agent", "agent ban", "yasak agent", "agent yasak"]);
const UNBAN_CMDS = new Set(["unban agent", "agent unban", "serbest agent", "agent serbest"]);

/** Classify an owner message as a ban/unban control command, or null. */
export function banCommand(text: string): "ban" | "unban" | null {
	const t = text.trim().toLowerCase();
	if (BAN_CMDS.has(t)) return "ban";
	if (UNBAN_CMDS.has(t)) return "unban";
	return null;
}

/** Try to spend one paid-render credit for jid. Mutates the ledger on success;
 * the caller persists. Limit <= 0 disables paid renders entirely. */
export function trySpend(
	ledger: CreditLedger,
	jid: string,
	limit: number,
	day: string = localDay(),
): SpendResult {
	if (!exactChatJid(jid) || !nonNegativeInteger(limit) || !validDay(day)) return { ok: false, reason: "limit" };
	if (ledger.banned.has(jid)) return { ok: false, reason: "banned" };
	const entry = ledger.usage.get(jid);
	if (entry && (!validDay(entry.day) || entry.day > day || !nonNegativeInteger(entry.used))) return { ok: false, reason: "limit" };
	const used = entry && entry.day === day ? entry.used : 0;
	if (used >= limit) return { ok: false, reason: "limit" };
	ledger.usage.set(jid, { day, used: used + 1 });
	return { ok: true, remaining: limit - (used + 1) };
}
