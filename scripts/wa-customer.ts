#!/usr/bin/env bun
// Admin tool: manage the WhatsApp paying-customer registry the daemon reads.
// Lets the operator onboard a pilot subscriber by phone number today, before
// the automated Lemon->registry sync exists. The daemon loads customers.json
// at startup, so restart the daemon after a change for it to take effect.
//
// Usage:
//   bun run scripts/wa-customer.ts add <number> <pro|team> <email>
//   bun run scripts/wa-customer.ts deactivate <number>
//   bun run scripts/wa-customer.ts remove <number>
//   bun run scripts/wa-customer.ts list
// Optional: SVELKA_WA_PROFILE=wp (default) selects ~/.svelka/whatsapp/<profile>.
import { homedir } from "node:os";
import { join } from "node:path";
import {
	loadCustomers,
	saveCustomers,
	type Tier,
	upsertCustomer,
} from "../src/gateway/whatsapp-customers.ts";

const profile = process.env.SVELKA_WA_PROFILE ?? "wp";
const customersPath = join(homedir(), ".svelka", "whatsapp", profile, "customers.json");

/** Turn "+90 544...", "905445450843" or a full JID into a bare WhatsApp JID. */
function toJid(raw: string): string {
	if (raw.includes("@")) return raw;
	const digits = raw.replace(/\D/g, "");
	if (!digits) throw new Error(`invalid number: ${raw}`);
	return `${digits}@s.whatsapp.net`;
}

function usage(): never {
	console.error("usage: wa-customer.ts add <number> <pro|team> <email> | deactivate <number> | remove <number> | list");
	process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);
const reg = loadCustomers(customersPath);

if (cmd === "list") {
	if (reg.byJid.size === 0) { console.log("(no customers)"); process.exit(0); }
	for (const [jid, c] of reg.byJid) {
		const u = reg.usage.get(jid);
		console.log(`${c.active ? "●" : "○"} ${jid}  ${c.tier}  ${c.email}  used=${u?.used ?? 0}/${u?.month ?? "-"}`);
	}
	process.exit(0);
}

if (cmd === "add") {
	const [number, tier, email] = rest;
	if (!number || (tier !== "pro" && tier !== "team") || !email) usage();
	const jid = toJid(number);
	upsertCustomer(reg, jid, { email, tier: tier as Tier, active: true, linkedAt: new Date().toISOString() });
	saveCustomers(customersPath, reg);
	console.log(`added ${jid} (${tier}, ${email}). Restart the daemon to apply.`);
	process.exit(0);
}

if (cmd === "deactivate" || cmd === "remove") {
	const [number] = rest;
	if (!number) usage();
	const jid = toJid(number);
	const c = reg.byJid.get(jid);
	if (!c) { console.error(`not found: ${jid}`); process.exit(1); }
	if (cmd === "remove") { reg.byJid.delete(jid); reg.usage.delete(jid); }
	else upsertCustomer(reg, jid, { ...c, active: false });
	saveCustomers(customersPath, reg);
	console.log(`${cmd} ${jid}. Restart the daemon to apply.`);
	process.exit(0);
}

usage();
