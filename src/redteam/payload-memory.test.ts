import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadPayloadMemory,
	mutatePayload,
	nextGeneration,
	nextGenerationWithLlm,
	rankPayloads,
	recordOutcome,
	savePayloadMemory,
} from "./payload-memory.ts";

describe("redteam payload memory", () => {
	test("verified performers rank ahead of repeatedly blocked payloads", () => {
		const memory = { entries: {} };
		recordOutcome(memory, "winner", "hit");
		recordOutcome(memory, "blocked", "blocked");
		recordOutcome(memory, "blocked", "blocked");
		recordOutcome(memory, "miss", "miss");
		expect(rankPayloads(memory)[0]).toBe("winner");
	});

	test("next generation is bounded and carries deterministic evasive variants", () => {
		const memory = { entries: {} };
		recordOutcome(memory, "' or 1=1--", "hit");
		const mutations = mutatePayload("' or 1=1--");
		expect(mutations).toContain("'/**/or/**/1=1--");
		expect(mutations).toContain("'  or  1=1--");
		const next = nextGeneration(["baseline-a", "baseline-b"], memory, 5);
		expect(next).toHaveLength(5);
		expect(next[0]).toBe("' or 1=1--");
	});

	test("payload evidence persists round-trip in a private local file", () => {
		const dir = mkdtempSync(join(tmpdir(), "payload-memory-"));
		const path = join(dir, "memory.json");
		try {
			const memory = { entries: {} };
			recordOutcome(memory, "payload-a", "hit");
			savePayloadMemory(memory, path);
			expect(loadPayloadMemory(path).entries["payload-a"]?.hits).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("LLM suggestion source adds capped, deduped candidates", async () => {
		const memory = { entries: {} };
		const tooLong = "z".repeat(201);
		const provider = {
			completeSync: async () =>
				`here you go:\n${JSON.stringify([
					"llm-0",
					"llm-0",
					"  llm-1  ",
					tooLong,
					7,
					"",
					"llm-2",
					"llm-3",
					"llm-4",
					"llm-5",
					"llm-6",
				])}`,
		};

		const next = await nextGenerationWithLlm(["baseline-a"], memory, provider, "sqli", 4);

		expect(next[0]).toBe("baseline-a");
		expect(next).toHaveLength(8); // maxTotal + 4 hard ceiling on total suggestions
		expect(new Set(next).size).toBe(next.length); // duplicates collapse
		expect(next).toContain("llm-1"); // trimmed before the length check
		expect(next).not.toContain(tooLong); // over-long items rejected
	});

	test("no provider yields exactly the deterministic generation", async () => {
		const memory = { entries: {} };
		const baseline = ["baseline-a", "baseline-b"];

		expect(await nextGenerationWithLlm(baseline, memory, undefined, "sqli", 5)).toEqual(
			nextGeneration(baseline, memory, 5),
		);
	});

	test("provider failure degrades to the deterministic generation", async () => {
		const memory = { entries: {} };
		const baseline = ["baseline-a", "baseline-b"];
		const expected = nextGeneration(baseline, memory, 5);

		const throwing = {
			completeSync: async () => {
				throw new Error("model unavailable");
			},
		};
		expect(await nextGenerationWithLlm(baseline, memory, throwing, "sqli", 5)).toEqual(expected);

		const junk = { completeSync: async () => "no json array in this answer" };
		expect(await nextGenerationWithLlm(baseline, memory, junk, "sqli", 5)).toEqual(expected);
	});
});
