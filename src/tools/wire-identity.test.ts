import { describe, expect, test } from "bun:test";
import { isIdentityConflict, wireWorkspaceSlug } from "./wire.ts";

describe("wireWorkspaceSlug", () => {
	test("uses the cwd leaf directory name", () => {
		expect(wireWorkspaceSlug("/Users/me/Projects/svelka-work")).toBe(
			"svelka-work",
		);
	});

	test("sanitizes non-id characters to dashes", () => {
		expect(wireWorkspaceSlug("/tmp/My Cool Project!")).toBe("My-Cool-Project");
	});

	test("caps the slug length", () => {
		const long = `/tmp/${"a".repeat(50)}`;
		expect(wireWorkspaceSlug(long).length).toBeLessThanOrEqual(24);
	});

	test("falls back to 'root' for an empty leaf", () => {
		expect(wireWorkspaceSlug("/")).toBe("root");
		expect(wireWorkspaceSlug("")).toBe("root");
	});
});

describe("isIdentityConflict", () => {
	test("detects the relay's 409 identity-key conflict", () => {
		expect(
			isIdentityConflict(
				new Error(
					'registration failed (409 Conflict): {"error":"persistent identity key conflict"}',
				),
			),
		).toBe(true);
		expect(isIdentityConflict("identity key conflict")).toBe(true);
		expect(isIdentityConflict(new Error("already registered"))).toBe(true);
	});

	test("does not flag unrelated errors", () => {
		expect(isIdentityConflict(new Error("connection refused"))).toBe(false);
		expect(isIdentityConflict(new Error("401 unauthorized"))).toBe(false);
		expect(isIdentityConflict("")).toBe(false);
	});
});
