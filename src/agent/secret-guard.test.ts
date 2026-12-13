import { describe, expect, test } from "bun:test";
import { redactSecrets, SECRET_MARK } from "./secret-guard.ts";

describe("secret output guard", () => {
	test("redacts bearer credentials case-insensitively and consumes padding", () => {
		const token = `${"a".repeat(28)}==`;
		for (const scheme of ["Bearer", "bearer", "BEARER"]) {
			const result = redactSecrets(`Authorization: ${scheme} ${token}`);
			expect(result.redacted).toBe(true);
			expect(result.text).toBe(`Authorization: ${SECRET_MARK}`);
			expect(result.text).not.toContain(token);
		}
	});

	test("redacts a bearer token ending in token punctuation without leaving a suffix", () => {
		const token = `${"b".repeat(24)}-_/`;
		const result = redactSecrets(`bearer ${token}, done`);
		expect(result.redacted).toBe(true);
		expect(result.text).toBe(`${SECRET_MARK}, done`);
	});

	test("does not redact short ordinary bearer prose", () => {
		const text = "Bearer short-token is an example, not a credential.";
		expect(redactSecrets(text)).toEqual({ text, redacted: false });
	});
});
