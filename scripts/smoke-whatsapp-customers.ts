#!/usr/bin/env bun
// Smoke: WhatsApp customer registry + monthly quota (whatsapp-customers.ts).
// Pure module tests (no socket): lookup gate, monthly spend/limit/rollover,
// inactive/unregistered refusal, persistence roundtrip, corrupt-file recovery.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomerRegistry } from "../src/gateway/whatsapp-customers.ts";
import {
	loadCustomers,
	localMonth,
	lookupCustomer,
	MONTHLY_QUOTA,
	refundMonthly,
	saveCustomers,
	trySpendMonthly,
	upsertCustomer,
} from "../src/gateway/whatsapp-customers.ts";

function throws(run: () => unknown): boolean { try { run(); return false; } catch { return true; } }

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-wa-customers-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

const PRO = "905551112233@s.whatsapp.net";
const TEAM = "905554445566@s.whatsapp.net";
const STRANGER = "905559998877@s.whatsapp.net";

function fresh(): CustomerRegistry {
	const reg: CustomerRegistry = { byJid: new Map(), usage: new Map() };
	upsertCustomer(reg, PRO, { email: "pro@x.com", tier: "pro", active: true, linkedAt: "2026-07-22" });
	upsertCustomer(reg, TEAM, { email: "team@x.com", tier: "team", active: true, linkedAt: "2026-07-22" });
	return reg;
}

// ── lookup gate ──────────────────────────────────────────────────────────────
{
	const reg = fresh();
	check("lookup: active pro found", lookupCustomer(reg, PRO)?.tier === "pro");
	check("lookup: unregistered → null", lookupCustomer(reg, STRANGER) === null);
	upsertCustomer(reg, PRO, { email: "pro@x.com", tier: "pro", active: false, linkedAt: "2026-07-22" });
	check("lookup: inactive → null", lookupCustomer(reg, PRO) === null);
}

// ── monthly spend / limit / rollover ─────────────────────────────────────────
{
	const reg = fresh();
	check("quota map: pro 100 / team 350", MONTHLY_QUOTA.pro === 100 && MONTHLY_QUOTA.team === 350);
	const r1 = trySpendMonthly(reg, PRO, "2026-07");
	check("pro spend 1 → remaining 99", r1.ok && r1.remaining === 99);
	// drain pro to the limit within the same month
	for (let i = 0; i < 98; i++) trySpendMonthly(reg, PRO, "2026-07");
	const rLast = trySpendMonthly(reg, PRO, "2026-07");
	check("pro 100th spend ok, remaining 0", rLast.ok && rLast.remaining === 0);
	const rOver = trySpendMonthly(reg, PRO, "2026-07");
	check("pro 101st refused (limit)", !rOver.ok && rOver.reason === "limit");
	// next month rolls over
	const rNext = trySpendMonthly(reg, PRO, "2026-08");
	check("next month rollover → fresh quota", rNext.ok && rNext.remaining === 99);
}

// ── refundMonthly: failed render gives the credit back ───────────────────────
{
	const reg = fresh();
	trySpendMonthly(reg, PRO, "2026-07"); // used 1
	trySpendMonthly(reg, PRO, "2026-07"); // used 2
	refundMonthly(reg, PRO, "2026-07");   // back to 1
	check("refund: used 2 then refund → 1", reg.usage.get(PRO)?.used === 1);
	const after = trySpendMonthly(reg, PRO, "2026-07");
	check("refund frees a slot (remaining reflects it)", after.ok && after.remaining === 98);
	// never below zero, and not across months
	refundMonthly(reg, PRO, "2026-07");
	refundMonthly(reg, PRO, "2026-07");
	refundMonthly(reg, PRO, "2026-07");
	check("refund never drops below 0", (reg.usage.get(PRO)?.used ?? 0) === 0);
	refundMonthly(reg, TEAM, "2026-07"); // no usage row yet
	check("refund on no-usage is a no-op", !reg.usage.has(TEAM) || reg.usage.get(TEAM)?.used === 0);
}

// ── unregistered / inactive can never spend ──────────────────────────────────
{
	const reg = fresh();
	const rStranger = trySpendMonthly(reg, STRANGER, "2026-07");
	check("stranger spend refused (unregistered)", !rStranger.ok && rStranger.reason === "unregistered");
	upsertCustomer(reg, TEAM, { email: "team@x.com", tier: "team", active: false, linkedAt: "2026-07-22" });
	const rInactive = trySpendMonthly(reg, TEAM, "2026-07");
	check("inactive spend refused (inactive)", !rInactive.ok && rInactive.reason === "inactive");
	check("stranger left no usage row", !reg.usage.has(STRANGER));
}

// ── persistence roundtrip ────────────────────────────────────────────────────
{
	const path = join(root, "customers.json");
	const reg = fresh();
	trySpendMonthly(reg, PRO, "2026-07");
	trySpendMonthly(reg, TEAM, "2026-07");
	saveCustomers(path, reg);
	const loaded = loadCustomers(path);
	check("roundtrip: pro record survives", loadCustomers(path) && lookupCustomer(loaded, PRO)?.email === "pro@x.com");
	check("roundtrip: team tier survives", lookupCustomer(loaded, TEAM)?.tier === "team");
	check("roundtrip: usage survives", loaded.usage.get(PRO)?.used === 1 && loaded.usage.get(TEAM)?.used === 1);
}

// ── corrupt / missing file recovery ──────────────────────────────────────────
{
	const missing = join(root, "does-not-exist.json");
	check("missing file → empty registry", loadCustomers(missing).byJid.size === 0);
	const bad = join(root, "corrupt.json");
	writeFileSync(bad, "{ not json ][");
	check("corrupt customer registry fails closed", throws(() => loadCustomers(bad)));
	const partial = join(root, "partial.json");
	writeFileSync(partial, JSON.stringify({ byJid: { [PRO]: { email: "x@x.com", tier: "gold", active: true, linkedAt: "z" } } }));
	check("invalid customer tier fails closed", throws(() => loadCustomers(partial)));
}

// ── localMonth format ────────────────────────────────────────────────────────
check("localMonth: YYYY-MM shape", /^\d{4}-\d{2}$/.test(localMonth(new Date(2026, 6, 22))) && localMonth(new Date(2026, 6, 22)) === "2026-07");

rmSync(root, { recursive: true, force: true });
console.error(`\nwhatsapp-customers: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
