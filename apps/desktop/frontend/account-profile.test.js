import { describe, test, expect } from "bun:test";
import { accountIdentity } from "./account-profile.js";

describe("accountIdentity", () => {
	test("never derives S from Signed in when no name is known", () => {
		expect(accountIdentity({ email: null })).toEqual({ label: "Signed in", initial: "👤" });
	});
	test("prefers the configured personal name", () => {
		expect(accountIdentity({ email: "someone@example.com" }, "Atakan Akbaba")).toEqual({ label: "Atakan Akbaba", initial: "A" });
	});
	test("uses account display name or the email handle", () => {
		expect(accountIdentity({ displayName: "İlker" }).initial).toBe("İ");
		expect(accountIdentity({ email: "user@example.com" }).initial).toBe("U");
	});
});
