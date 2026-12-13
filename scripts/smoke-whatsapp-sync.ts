#!/usr/bin/env bun
import type { CustomerRegistry } from "../src/gateway/whatsapp-customers.ts";
import type { RemoteCustomer } from "../src/gateway/whatsapp-sync.ts";
// Smoke: WhatsApp customer sync (whatsapp-sync.ts). Pure + mock-fetch tests:
// payload parsing, reconcile (add/update/revoke-absent, usage preserved),
// fail-safe on bad fetch, code parsing, verify redemption.
import {
	fetchCustomerList,
	parseCustomerList,
	parseVerifyCode,
	reconcileCustomers,
	verifyCode,
} from "../src/gateway/whatsapp-sync.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const A = "905551112233@s.whatsapp.net";
const B = "905554445566@s.whatsapp.net";

// ── parseCustomerList ────────────────────────────────────────────────────────
{
	const good = parseCustomerList({ customers: [{ jid: A, email: "a@x.com", tier: "pro", active: true }] });
	check("parse: valid row accepted", good?.length === 1 && good[0].tier === "pro");
	check("parse: non-array → null", parseCustomerList({ customers: "nope" }) === null);
	check("parse: missing field row dropped", parseCustomerList({ customers: [{ jid: A, email: "a@x.com" }] }) === null);
	check("parse: bad tier dropped", parseCustomerList({ customers: [{ jid: A, email: "a@x.com", tier: "gold", active: true }] }) === null);
	check("parse: jid must look like a jid", parseCustomerList({ customers: [{ jid: "nope", email: "a@x.com", tier: "pro", active: true }] }) === null);
}

// ── reconcile: add / update / revoke-absent / usage preserved ────────────────
{
	const reg: CustomerRegistry = { byJid: new Map(), usage: new Map() };
	reg.byJid.set(A, { email: "a@x.com", tier: "pro", active: true, linkedAt: "2026-01-01" });
	reg.usage.set(A, { month: "2026-07", used: 5 });
	reg.byJid.set(B, { email: "b@x.com", tier: "team", active: true, linkedAt: "2026-01-01" });

	const remote: RemoteCustomer[] = [
		{ jid: A, email: "a@x.com", tier: "team", active: true }, // upgraded pro→team
		// B absent → should be revoked (active:false)
	];
	reconcileCustomers(reg, remote, new Date(2026, 6, 22));
	check("reconcile: A tier updated pro→team", reg.byJid.get(A)?.tier === "team");
	check("reconcile: A linkedAt preserved", reg.byJid.get(A)?.linkedAt === "2026-01-01");
	check("reconcile: A usage counter preserved", reg.usage.get(A)?.used === 5);
	check("reconcile: absent B revoked (inactive)", reg.byJid.get(B)?.active === false);
	check("reconcile: B not deleted (audit)", reg.byJid.has(B));
}

// ── parseVerifyCode ──────────────────────────────────────────────────────────
check("code: bare SVK-4F9K2A", parseVerifyCode("SVK-4F9K2A") === "SVK-4F9K2A");
check("code: lower-case normalized", parseVerifyCode("svk-4f9k2a") === "SVK-4F9K2A");
check("code: inside a sentence", parseVerifyCode("kodum SVK-ABC123 buyrun") === "SVK-ABC123");
check("code: ordinary chatter → null", parseVerifyCode("merhaba nasilsin") === null);
check("code: /img is not a code", parseVerifyCode("/img red fox") === null);
check("code: empty → null", parseVerifyCode("") === null);

// ── fetchCustomerList: fail-safe ─────────────────────────────────────────────
async function main(): Promise<void> {
	const okFetch = (async () => new Response(JSON.stringify({ customers: [{ jid: A, email: "a@x.com", tier: "pro", active: true }] }), { status: 200 })) as unknown as typeof fetch;
	const got = await fetchCustomerList("https://sync.test", "tok", okFetch);
	check("fetch: ok returns parsed list", got?.length === 1);

	const err500 = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
	check("fetch: 500 → null (registry untouched)", (await fetchCustomerList("https://sync.test", "tok", err500)) === null);

	const throws = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
	check("fetch: network throw → null", (await fetchCustomerList("https://sync.test", "tok", throws)) === null);

	// ── verifyCode ───────────────────────────────────────────────────────────
	const vOk = (async () => new Response(JSON.stringify({ ok: true, email: "a@x.com", tier: "pro" }), { status: 200 })) as unknown as typeof fetch;
	const vr = await verifyCode("https://sync.test", "tok", A, "SVK-4F9K2A", vOk);
	check("verify: valid code → ok + tier", vr?.ok === true && vr.tier === "pro");

	const vNo = (async () => new Response(JSON.stringify({ ok: false }), { status: 200 })) as unknown as typeof fetch;
	const vrn = await verifyCode("https://sync.test", "tok", A, "SVK-BADBAD", vNo);
	check("verify: rejected code → {ok:false}", vrn?.ok === false);

	const vErr = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
	check("verify: server error → null (no grant)", (await verifyCode("https://sync.test", "tok", A, "SVK-4F9K2A", vErr)) === null);

	console.error(`\nwhatsapp-sync: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

void main();
