import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";
import { buildSessionLearningBatch, markSessionLearningBatch, sessionLearningInputProcessed } from "./session-learning.ts";

describe("adaptive sanitization parity and edge cases", () => {
	test("preserves exact newline structure at EOF with and without trailing newline", () => {
		expect(sanitizeAdaptiveLearnerText("keep\npassword: x")).toBe("keep");
		expect(sanitizeAdaptiveLearnerText("keep\npassword: x\n")).toBe("keep");
		expect(sanitizeAdaptiveLearnerText("keep\npassword = x\n")).toBe("keep\n");
		expect(sanitizeAdaptiveLearnerText("password: x\nkeep")).toBe("keep");
		expect(sanitizeAdaptiveLearnerText("password: x")).toBe("");
		expect(sanitizeAdaptiveLearnerText("")).toBe("");
		expect(sanitizeAdaptiveLearnerText("a\npassword: x\nb\nsecret: y\nc")).toBe("a\nb\nc");
	});

	test("handles all 11 shaped secret formats via redactSecrets", () => {
		const samples = [
			"-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
			`sk-ant-${"a".repeat(24)}`,
			"AKIAIOSFODNN7EXAMPLE",
			`AIza${"B".repeat(35)}`,
			`ya29.${"c".repeat(24)}`,
			`ghp_${"d".repeat(36)}`,
			`github_pat_${"e".repeat(60)}`,
			`xoxb-${"1".repeat(12)}`,
			`rk_test_${"f".repeat(20)}`,
			"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.c2lnbmF0dXJlMTIz",
			`Bearer ${"g".repeat(24)}`,
		];
		for (const sample of samples) {
			const input = `keep line\nuse ${sample}\ntrailing line`;
			expect(adaptiveTextContainsSecret(input)).toBe(true);
			expect(sanitizeAdaptiveLearnerText(input)).toBe(redactSecrets(input).text);
		}
	});

	test("preserves non-secret explicit YAML probes and drops secret ones", () => {
		const safeProbe = "?\n  # harmless key\n  service_name\n: my-app\nPrefer small diffs.";
		expect(adaptiveTextContainsSecret(safeProbe)).toBe(false);
		expect(sanitizeAdaptiveLearnerText(safeProbe)).toBe(safeProbe);

		const eofProbe = "keep\n?\n  # trailing probe";
		expect(adaptiveTextContainsSecret(eofProbe)).toBe(false);
		expect(sanitizeAdaptiveLearnerText(eofProbe)).toBe(eofProbe);

		const secretProbe = "keep\n?\n  # comment\n  password\n  : super-secret\nvisible";
		expect(adaptiveTextContainsSecret(secretProbe)).toBe(true);
		expect(sanitizeAdaptiveLearnerText(secretProbe)).toBe("keep\nvisible");
	});

	test("handles git diff markers, escaped JSON/JSON5 keys, heredocs, and Turkish secrets", () => {
		const tricky = [
			"keep 1",
			"+- ? !secret\n+   password\n+   : diff-secret",
			'"pass\\u0077ord": "json-escaped"',
			"'api_\\x6bey': 'hex-escaped'",
			"pa\\u0073sphrase: bare-escaped",
			"parola şudur: gizli-parola",
			"şifre = gizli-şifre",
			"token=<< 'EOF'\nline1\nEOF",
			'api_key: """\nmultiline\n"""',
			'secret: {\n  "nested": [1, 2, /* */ 3]\n}',
			"keep 2",
		].join("\n");

		expect(adaptiveTextContainsSecret(tricky)).toBe(true);
		expect(sanitizeAdaptiveLearnerText(tricky)).toBe("keep 1\nkeep 2");
	});

	test("handles large benign inputs containing harmless trigger substrings and trailing secret", () => {
		const benignBad = `${"const tokenizer = 1;\n// Is this clean?\nname: app\n".repeat(4000)}Keep commits focused.`;
		expect(adaptiveTextContainsSecret(benignBad)).toBe(false);
		expect(sanitizeAdaptiveLearnerText(benignBad)).toBe(benignBad);

		const withLateSecret = `${benignBad}\npassword: late-secret-value\nFinal line.`;
		expect(adaptiveTextContainsSecret(withLateSecret)).toBe(true);
		expect(sanitizeAdaptiveLearnerText(withLateSecret)).toBe(`${benignBad}\nFinal line.`);
	});

	test("handles Unicode long-s and Kelvin-sign fold candidates in non-ASCII text", () => {
		const kelvin = "Önceki notlar.\nsecret_Key: hidden-val\nTemiz satır.";
		expect(adaptiveTextContainsSecret(kelvin)).toBe(true);
		expect(sanitizeAdaptiveLearnerText(kelvin)).toBe("Önceki notlar.\nTemiz satır.");

		const longS = "Önceki notlar.\npaſsword: hidden-val\nTemiz satır.";
		expect(adaptiveTextContainsSecret(longS)).toBe(true);
		expect(sanitizeAdaptiveLearnerText(longS)).toBe("Önceki notlar.\nTemiz satır.");
	});
});

describe("session-learning and adaptive-runtime cache/bounds coherence", () => {
	test("session-learning cache invalidates if caller mutates session.text", () => {
		const home = mkdtempSync(join(tmpdir(), "taste-cache-coherence-"));
		try {
			const session = {
				id: "s1",
				source: "historical_session" as const,
				text: "Prefer deterministic verification.",
			};
			expect(sessionLearningInputProcessed("id1", session, home)).toBe(false);
			const b1 = buildSessionLearningBatch("id1", [session], home)!;
			expect(b1.text).toContain("Prefer deterministic verification.");
			markSessionLearningBatch("id1", b1, home);
			expect(sessionLearningInputProcessed("id1", session, home)).toBe(true);

			// Mutate text on the same object reference: cache must recompute instead of using stale text/cursor.
			session.text = "password=leak\nPrefer minimal diffs.";
			expect(sessionLearningInputProcessed("id1", session, home)).toBe(false);
			const b2 = buildSessionLearningBatch("id1", [session], home)!;
			expect(b2.text).toContain("Prefer minimal diffs.");
			expect(b2.text).not.toContain("leak");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("learnFromCompletedTurn skips compiler when model returns 0 candidates and honors empty-after-sanitization", async () => {
		const home = mkdtempSync(join(tmpdir(), "taste-runtime-empty-"));
		try {
			let calls = 0;
			const emptyRes = await learnFromCompletedTurn(
				{ home, model: { async infer() { calls++; return []; } } },
				{ sessionId: "s1", text: "Please keep future changes small and verified." },
			);
			expect(calls).toBe(1);
			expect(emptyRes.triggered).toBe(true);
			expect(emptyRes.candidates).toEqual([]);
			expect(emptyRes.observations).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
