// Zeus durable-memory tests: prior lessons are injected into a worker's
// system prompt, and memory plumbing never takes a worker down.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { microPrompt, defaultLessonRetriever } from "./zeus.ts";
import type { ZeusProfile } from "./profiles.ts";

const profile: ZeusProfile = {
	name: "scout",
	tools: ["Grep", "Glob", "Read"],
	maxTurns: 8,
};

// defaultLessonRetriever reads the real lesson store via runtimeHome(); point
// it at a throwaway store so the test is deterministic and immune to real-store
// churn (the rolling-window logic archives lessons out of records/).
const TEST_HOME = join(tmpdir(), "svelka-zeus-memory-test");
const TEST_RECORDS = join(TEST_HOME, ".svelka", "learning", "lessons", "records");
const PREV_HOME = process.env.SVELKA_RUNTIME_HOME;
const PREV_NAKATA_HOME = process.env.NAKATA_RUNTIME_HOME;

beforeAll(() => {
	rmSync(TEST_HOME, { recursive: true, force: true });
	mkdirSync(TEST_RECORDS, { recursive: true });
	writeFileSync(
		join(TEST_RECORDS, "verified-do-78acd38253.json"),
		JSON.stringify({
			name: "verified-do-78acd38253",
			kind: "do",
			description: "grep the codebase with -n before claiming a symbol exists",
			body: "Use Grep with -n and verify before claiming.",
			createdAt: new Date().toISOString(),
			lastUsedAt: new Date().toISOString(),
			useCount: 1,
			successCount: 1,
			failureCount: 0,
			recentUses: [],
			provenance: { episodeId: "test", outcome: "VERIFIED", checks: [], failedTools: [] },
			tags: ["tool:Grep"],
			verified: true,
			injectionCount: 0,
			lastInjectedAt: null,
		}),
	);
	process.env.SVELKA_RUNTIME_HOME = TEST_HOME;
	// nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
	// shadow the temp home and hit the operator's real lessons store.
	process.env.NAKATA_RUNTIME_HOME = TEST_HOME;
});

afterAll(() => {
	if (PREV_HOME === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = PREV_HOME;
	if (PREV_NAKATA_HOME === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = PREV_NAKATA_HOME;
	rmSync(TEST_HOME, { recursive: true, force: true });
});

describe("microPrompt memory injection", () => {
	it("adds a Prior lessons block when memory is provided", () => {
		const prompt = microPrompt(profile, "- [avoid] write_file: verify after write");
		expect(prompt).toContain("## Prior lessons");
		expect(prompt).toContain("- [avoid] write_file: verify after write");
	});

	it("omits the block when memory is empty", () => {
		const prompt = microPrompt(profile, "");
		expect(prompt).not.toContain("## Prior lessons");
	});

	it("omits the block when memory is only whitespace", () => {
		const prompt = microPrompt(profile, "   \n  ");
		expect(prompt).not.toContain("## Prior lessons");
	});

	it("keeps the evidence contract intact when memory is present", () => {
		const prompt = microPrompt(profile, "- [do] grep: use -n");
		expect(prompt).toContain("CLAIM:");
		expect(prompt).toContain("EVIDENCE:");
		expect(prompt).toContain("CONFIDENCE:");
	});
});

describe("defaultLessonRetriever", () => {
	it("returns lesson lines when the store has a matching lesson", () => {
		// The harness store has at least one lesson (verified-do-78acd38253);
		// a query sharing its vocabulary must surface it as prompt text.
		const out = defaultLessonRetriever("grep the codebase");
		expect(out).toContain("- [");
		expect(out).toContain(":");
	});

	it("never throws and returns a string even for an empty query", () => {
		expect(typeof defaultLessonRetriever("")).toBe("string");
	});
});
