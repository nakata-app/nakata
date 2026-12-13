import { describe, expect, test } from "bun:test";
import { matchPatterns } from "./patterns.ts";
import {
	HybridInterpreter,
	validateDelta,
	extractJson,
	type CompleteFn,
} from "./interpreter.ts";

describe("deterministic patterns", () => {
	test("captures a persistent UI constraint (Scenario A)", () => {
		const r = matchPatterns("login hala bozuk düzelt ama ui'a dokunma");
		expect(r.partial.addConstraints?.some((c) => /ui/i.test(c.text))).toBe(true);
		expect(r.partial.addConstraints?.[0]?.persistence).toBe("persistent");
	});

	test("captures a no-dependencies constraint, typo tolerant (Scenario B)", () => {
		for (const msg of ["dependency ekleme", "depedency ekleme", "no new dependencies"]) {
			const r = matchPatterns(msg);
			expect(r.partial.addConstraints?.some((c) => /depend/i.test(c.text))).toBe(true);
		}
	});

	test("deduplicates the UI constraint (no double 'Do not modify ui')", () => {
		const r = matchPatterns("ui'a dokunma");
		const uiRules = (r.partial.addConstraints ?? []).filter((c) => /ui/i.test(c.text));
		expect(uiRules.length).toBe(1);
		expect(uiRules[0]!.text).toBe("Do not modify the UI");
	});

	test("revert phrases flag a revert without inventing a target", () => {
		const r = matchPatterns("son yaptığını geri al");
		expect(r.partial.revertTarget).toBeDefined();
		expect(r.partial.iterationTypes).toContain("REVERT");
	});

	test("alternative-approach needs the model to phrase/resolve", () => {
		const r = matchPatterns("olmadı başka şekilde çöz");
		expect(r.needsModel).toBe(true);
	});

	test("override phrase lifts a prior blanket restriction (Scenario F)", () => {
		const r = matchPatterns("gerekirse zod ekleyebilirsin");
		expect(r.partial.removeConstraints?.length).toBeGreaterThan(0);
		expect(r.partial.iterationTypes).toContain("REMOVE_CONSTRAINT");
	});
});

describe("delta validation (Scenario H — malformed model output)", () => {
	test("rejects non-object", () => {
		expect(validateDelta(null, "raw")).toBeNull();
		expect(validateDelta(42, "raw")).toBeNull();
	});

	test("keeps only valid iteration types and defaults instruction to raw", () => {
		const d = validateDelta({ iteration_types: ["IMPLEMENT", "NONSENSE"] }, "fix login");
		expect(d?.iterationTypes).toEqual(["IMPLEMENT"]);
		expect(d?.currentInstruction).toBe("fix login");
	});

	test("extractJson unwraps a fenced block", () => {
		const j = extractJson('here:\n```json\n{"a":1}\n```') as { a: number };
		expect(j.a).toBe(1);
	});
});

describe("HybridInterpreter fallback safety (Scenario H, §51)", () => {
	test("no model → deterministic result, never throws", async () => {
		const i = new HybridInterpreter();
		const r = await i.interpret({ rawUserInput: "login düzelt ui'a dokunma" });
		expect(r.delta.addConstraints.some((c) => /ui/i.test(c.text))).toBe(true);
	});

	test("model returns junk → falls back to deterministic, stays usable", async () => {
		const junk: CompleteFn = async () => "not json at all";
		const i = new HybridInterpreter(junk);
		const r = await i.interpret({ rawUserInput: "olmadı başka şekilde çöz" });
		expect(r.usedFallback).toBe(true);
		expect(r.delta.currentInstruction).toBe("olmadı başka şekilde çöz");
	});

	test("model throws → falls back, does not propagate", async () => {
		const boom: CompleteFn = async () => {
			throw new Error("timeout");
		};
		const i = new HybridInterpreter(boom);
		const r = await i.interpret({ rawUserInput: "geri al" });
		expect(r.source).toBe("fallback");
	});

	test("valid model delta is unioned with deterministic literals (§37)", async () => {
		const model: CompleteFn = async () =>
			JSON.stringify({ iteration_types: ["ALTERNATIVE_APPROACH"], current_instruction: "try another way", confidence: 0.9 });
		const i = new HybridInterpreter(model);
		// deterministic pass also catches the persistent UI constraint; it must
		// survive even though the model omitted it.
		const r = await i.interpret({ rawUserInput: "başka çözüm dene ama ui'a dokunma" });
		expect(r.source).toBe("model");
		expect(r.delta.addConstraints.some((c) => /ui/i.test(c.text))).toBe(true);
	});
});
