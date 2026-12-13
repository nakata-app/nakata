#!/usr/bin/env bun
// Smoke: WhatsApp image-gen credit + ban layer (whatsapp-credits.ts).
// Pure module tests (no socket): command parsing, spend/limit/rollover, ban,
// persistence roundtrip, corrupt-file recovery, limit 0.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreditLedger } from "../src/gateway/whatsapp-credits.ts";
import {
	banCommand,
	DEFAULT_IMAGE_DAILY_LIMIT,
	loadLedger,
	localDay,
	saveLedger,
	trySpend,
} from "../src/gateway/whatsapp-credits.ts";

function throws(run: () => unknown): boolean { try { run(); return false; } catch { return true; } }

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-wa-credits-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

const JID = "905551112233@s.whatsapp.net";

// ── banCommand parsing ───────────────────────────────────────────────────────
check("banCommand: 'ban agent' → ban", banCommand("ban agent") === "ban");
check("banCommand: ' AGENT YASAK ' → ban", banCommand(" AGENT YASAK ") === "ban");
check("banCommand: 'unban agent' → unban", banCommand("unban agent") === "unban");
check("banCommand: 'agent serbest' → unban", banCommand("agent serbest") === "unban");
check("banCommand: bare digit never bans", banCommand("3") === null && banCommand("4") === null);
check("banCommand: substring does not trip", banCommand("bu adama ban agent atalim mi") === null);
check("banCommand: plain text → null", banCommand("naber") === null);

// ── trySpend: limit + rollover + ban ─────────────────────────────────────────
{
	const ledger: CreditLedger = { banned: new Set(), usage: new Map() };
	const r1 = trySpend(ledger, JID, 2, "2026-07-17");
	const r2 = trySpend(ledger, JID, 2, "2026-07-17");
	const r3 = trySpend(ledger, JID, 2, "2026-07-17");
	check("spend 1/2 ok, remaining 1", r1.ok && r1.remaining === 1);
	check("spend 2/2 ok, remaining 0", r2.ok && r2.remaining === 0);
	check("spend 3/2 refused with 'limit'", !r3.ok && r3.reason === "limit");
	const r4 = trySpend(ledger, JID, 2, "2026-07-18");
	check("new day rolls the counter over", r4.ok && r4.remaining === 1);
	const other = trySpend(ledger, "15551234567@g.us", 2, "2026-07-18");
	check("counters are per-jid", other.ok && other.remaining === 1);

	ledger.banned.add(JID);
	const banned = trySpend(ledger, JID, 2, "2026-07-19");
	check("banned jid refused with 'banned'", !banned.ok && banned.reason === "banned");

	const zero = trySpend({ banned: new Set(), usage: new Map() }, JID, 0, "2026-07-17");
	check("limit 0 disables paid renders", !zero.ok && zero.reason === "limit");
}

// ── persistence roundtrip ────────────────────────────────────────────────────
{
	const path = join(root, "credits.json");
	const ledger: CreditLedger = { banned: new Set(["15550000001@g.us"]), usage: new Map() };
	trySpend(ledger, JID, 5, "2026-07-17");
	saveLedger(path, ledger);
	const back = loadLedger(path);
	check("roundtrip: ban survives", back.banned.has("15550000001@g.us"));
	const entry = back.usage.get(JID);
	check("roundtrip: usage survives", entry?.day === "2026-07-17" && entry.used === 1);
	const after = trySpend(back, JID, 5, "2026-07-17");
	check("roundtrip: counter continues (remaining 3)", after.ok && after.remaining === 3);
}

// ── corrupt / missing files never throw ──────────────────────────────────────
{
	const missing = loadLedger(join(root, "nope.json"));
	check("missing file → empty ledger", missing.banned.size === 0 && missing.usage.size === 0);
	const corruptPath = join(root, "corrupt.json");
	writeFileSync(corruptPath, "{not json");
	check("corrupt ledger fails closed instead of resetting bans/quota", throws(() => loadLedger(corruptPath)));
	const wrongShape = join(root, "shape.json");
	writeFileSync(wrongShape, JSON.stringify({ banned: [1, "ok@g.us"], usage: { a: { day: 5, used: "x" }, b: { day: "2026-07-17", used: -1 } } }));
	check("invalid ledger entries fail closed rather than silently dropping quotas", throws(() => loadLedger(wrongShape)));
}

// ── localDay sanity ──────────────────────────────────────────────────────────
check("localDay formats YYYY-MM-DD", /^\d{4}-\d{2}-\d{2}$/.test(localDay(new Date(2026, 0, 5))) && localDay(new Date(2026, 0, 5)) === "2026-01-05");
check("default daily limit is a positive integer", Number.isInteger(DEFAULT_IMAGE_DAILY_LIMIT) && DEFAULT_IMAGE_DAILY_LIMIT > 0);

rmSync(root, { recursive: true, force: true });
console.error(`smoke-whatsapp-credits: ${pass} ok, ${fail} fail`);
if (fail > 0) process.exit(1);
