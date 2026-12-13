import { describe, expect, test } from "bun:test";
import { userRequestText } from "./user-request.ts";

describe("userRequestText", () => {
	test("returns raw prompt when no harness blocks are appended", () => {
		expect(userRequestText("hello world")).toBe("hello world");
		expect(userRequestText("az onxe bi aession kapandi")).toBe("az onxe bi aession kapandi");
	});

	test("strips [standing user preferences] and trailing harness context", () => {
		const raw =
			"az onxe bi aession kapandi agy veya nakata hangisiydi 22:40 sonrasi\n\n" +
			"[standing user preferences, follow in this reply: do not ask what to do after a greeting; bana sorma, otonom devam et; böyle hata yaoma]\n\n" +
			"[dynamic task context]\n" +
			"# Current date\n" +
			"Today is Thursday, November 5, 2026\n" +
			"# Procedural Memory\n" +
			"Atakan kuralı...";

		expect(userRequestText(raw)).toBe("az onxe bi aession kapandi agy veya nakata hangisiydi 22:40 sonrasi");
	});

	test("strips single-newline [standing user preferences] without leading blank line", () => {
		const raw = "soru\n[standing user preferences, follow in this reply: xyz]";
		expect(userRequestText(raw)).toBe("soru");
	});

	test("strips [dynamic task context] directly", () => {
		const raw = "merhaba\n[dynamic task context]\n# Current date";
		expect(userRequestText(raw)).toBe("merhaba");
	});

	test("strips [turn boundary] blocks", () => {
		const raw = "hey\n\n[turn boundary]\nConversational turn";
		expect(userRequestText(raw)).toBe("hey");
	});
});
