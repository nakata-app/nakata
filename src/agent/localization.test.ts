import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	extractTaskTokens,
	findSymbolHints,
	isIgnoredPath,
	localizeTask,
	scoreFileCandidate,
} from "./localization.ts";


describe("extractTaskTokens", () => {
	it("extracts explicit file paths and code identifiers", () => {
		const task = "Fix the bug in src/agent/compaction.ts where resolveCompactionThreshold overflows";
		const tokens = extractTaskTokens(task);
		expect(tokens.pathTokens).toContain("src/agent/compaction.ts");
		expect(tokens.codeTokens).toContain("resolveCompactionThreshold");
		expect(tokens.codeTokens).toContain("compaction");
		expect(tokens.codeTokens).toContain("threshold");
		// Stopwords stripped
		expect(tokens.rawTokens).not.toContain("the");
		expect(tokens.rawTokens).not.toContain("fix");
		expect(tokens.rawTokens).not.toContain("bug");
	});

	it("extracts backticked code tokens", () => {
		const task = "Update `trimAgedToolResults` to handle `maxRecentToolOutputChars`";
		const tokens = extractTaskTokens(task);
		expect(tokens.codeTokens).toContain("trimAgedToolResults");
		expect(tokens.codeTokens).toContain("maxRecentToolOutputChars");
	});

	it("handles empty or whitespace tasks gracefully", () => {
		expect(extractTaskTokens("").rawTokens).toEqual([]);
		expect(extractTaskTokens("   ").pathTokens).toEqual([]);
		expect(extractTaskTokens(null as unknown as string).codeTokens).toEqual([]);
	});
});

describe("isIgnoredPath", () => {
	it("identifies build artifacts, vcs, and binary assets as ignored", () => {
		expect(isIgnoredPath("node_modules/foo/index.js")).toBe(true);
		expect(isIgnoredPath(".git/HEAD")).toBe(true);
		expect(isIgnoredPath("dist/bundle.js")).toBe(true);
		expect(isIgnoredPath("src/assets/logo.png")).toBe(true);
		expect(isIgnoredPath("bun.lock")).toBe(true);
	});

	it("keeps legitimate source files", () => {
		expect(isIgnoredPath("src/agent/compaction.ts")).toBe(false);
		expect(isIgnoredPath("src/agent/engine.ts")).toBe(false);
		expect(isIgnoredPath("README.md")).toBe(false);
	});
});

describe("scoreFileCandidate", () => {
	it("gives highest score to exact path matches", () => {
		const { score: exactScore } = scoreFileCandidate(
			"src/agent/compaction.ts",
			["src/agent/compaction.ts"],
			["compaction"],
		);
		const { score: partialScore } = scoreFileCandidate(
			"src/other/compaction-helper.ts",
			["src/agent/compaction.ts"],
			["compaction"],
		);
		expect(exactScore).toBeGreaterThan(partialScore);
	});

	it("downranks test files unless explicitly asked", () => {
		const { score: srcScore } = scoreFileCandidate(
			"src/agent/compaction.ts",
			[],
			["compaction"],
		);
		const { score: testScore } = scoreFileCandidate(
			"src/agent/compaction.test.ts",
			[],
			["compaction"],
		);
		expect(srcScore).toBeGreaterThan(testScore);
	});
});

describe("findSymbolHints", () => {
	it("locates declared functions or classes matching tokens", () => {
		const tmp = mkdtempSync(join(tmpdir(), "loc-symbol-test-"));
		try {
			const filePath = join(tmp, "sample.ts");
			writeFileSync(
				filePath,
				[
					"export interface Config { timeout: number; }",
					"export function runSpecialLoop(): void {",
					"  console.log('running');",
					"}",
				].join("\n"),
			);
			const hints = findSymbolHints(filePath, ["runSpecialLoop", "Config"]);
			expect(hints.length).toBeGreaterThan(0);
			expect(hints.some((h) => h.includes("runSpecialLoop"))).toBe(true);
			expect(hints.some((h) => h.includes("Config"))).toBe(true);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("localizeTask (end-to-end B2 ranking)", () => {
	it("ranks files matching task terms and formats clean guide", () => {
		const fileList = [
			"src/agent/compaction.ts",
			"src/agent/engine.ts",
			"src/agent/compaction-trim.test.ts",
			"src/tui2/shared/App.tsx",
			"src/harness/auto-lesson.ts",
		];
		const res = localizeTask({
			cwd: "/fake/root",
			task: "Fix resolveCompactionThreshold overflow in compaction.ts",
			fileList,
			inspectSymbols: false,
		});
		expect(res.candidates.length).toBeGreaterThan(0);
		expect(res.candidates[0]!.path).toBe("src/agent/compaction.ts");
		expect(res.formattedGuide).toContain("# Code Localization Candidates (B2 Agentless)");
		expect(res.formattedGuide).toContain("src/agent/compaction.ts");
		// Ensure no em-dashes in generated guide
		expect(res.formattedGuide).not.toContain("—");
	});

	it("returns empty result when no relevant tokens found", () => {
		const res = localizeTask({
			cwd: "/fake/root",
			task: "hello please help",
			fileList: ["src/agent/engine.ts"],
		});
		expect(res.candidates).toEqual([]);
		expect(res.formattedGuide).toBe("");
	});
});

describe("localization guide formatting", () => {
	it("formats localization candidate guide correctly for tasks", () => {
		const res = localizeTask({
			cwd: process.cwd(),
			task: "Fix threshold issue in src/agent/compaction.ts",
			fileList: [
				"src/agent/compaction.ts",
				"src/agent/engine.ts",
				"src/agent/query.ts",
			],
		});
		expect(res.candidates.length).toBeGreaterThan(0);
		expect(res.candidates[0]!.path).toBe("src/agent/compaction.ts");
		expect(res.formattedGuide).toContain("# Code Localization Candidates (B2 Agentless)");
		expect(res.formattedGuide).toContain("src/agent/compaction.ts");
	});

	it("returns empty guide when no candidate files match", () => {
		const res = localizeTask({
			cwd: process.cwd(),
			task: "Fix threshold issue in src/agent/compaction.ts",
			fileList: [
				"docs/readme.md",
				"package.json",
			],
		});
		expect(res.candidates.length).toBe(0);
		expect(res.formattedGuide).toBe("");
	});
});

