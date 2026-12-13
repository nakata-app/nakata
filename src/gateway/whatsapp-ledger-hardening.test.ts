import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLedger } from "./whatsapp-credits.ts";
import { loadCustomers } from "./whatsapp-customers.ts";

test("corrupt credit ledger is rejected instead of resetting bans and daily usage", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-credit-ledger-"));
	const path = join(dir, "credits.json");
	try {
		writeFileSync(path, "{broken");
		expect(() => loadLedger(path)).toThrow("cannot parse WhatsApp credit ledger");
		writeFileSync(path, JSON.stringify({ banned: [], usage: { jid: { day: "bad", used: 0 } } }));
		expect(() => loadLedger(path)).toThrow("invalid usage.jid");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt customer registry is rejected instead of resetting monthly quota", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-customer-ledger-"));
	const path = join(dir, "customers.json");
	try {
		writeFileSync(
			path,
			JSON.stringify({
				byJid: {
					"15551234567@s.whatsapp.net": {
						email: "user@example.com",
						tier: "pro",
						active: true,
						linkedAt: new Date().toISOString(),
					},
				},
				usage: { "15551234567@s.whatsapp.net": { month: "2026-09", used: -1 } },
			}),
		);
		expect(() => loadCustomers(path)).toThrow("invalid usage.15551234567@s.whatsapp.net");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing ledgers still represent a clean first run", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-ledger-first-run-"));
	try {
		expect(loadLedger(join(dir, "credits.json")).banned.size).toBe(0);
		expect(loadCustomers(join(dir, "customers.json")).usage.size).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
