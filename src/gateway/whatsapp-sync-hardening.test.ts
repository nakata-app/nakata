import { expect, test } from "bun:test";
import { parseCustomerList } from "./whatsapp-sync.ts";

const valid = {
	jid: "15551234567@s.whatsapp.net",
	email: "user@example.com",
	tier: "pro",
	active: true,
};

test("customer sync rejects an entire snapshot when any row is malformed", () => {
	expect(
		parseCustomerList({
			customers: [valid, { jid: "broken", email: "bad@example.com", tier: "pro", active: true }],
		}),
	).toBeNull();
});

test("customer sync rejects duplicate JIDs instead of accepting an ambiguous snapshot", () => {
	expect(
		parseCustomerList({
			customers: [valid, { ...valid, email: "other@example.com", active: false }],
		}),
	).toBeNull();
});

test("customer sync still accepts a valid empty authoritative snapshot", () => {
	expect(parseCustomerList({ customers: [] })).toEqual([]);
});
