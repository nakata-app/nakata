import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import {
	extractTaskTokens,
	findSymbolHints,
	localizeTask,
	scoreFileCandidate,
} from "./localization.ts";

function withFiles<T>(files: Record<string, string>, run: (cwd: string, names: string[]) => T): T {
	const cwd = mkdtempSync(join(tmpdir(), "gen025-localization-"));
	try {
		for (const [name, content] of Object.entries(files)) {
			const target = join(cwd, name);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content);
		}
		return run(cwd, Object.keys(files));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

describe("GEN-025 Agentless B2 localization accuracy", () => {
	it("retrieves backticked, acronym, and compiler-path targets at Rank 1", () => {
		const tick = String.fromCharCode(96);
		const tasks = [
			{ task: "Update " + tick + "trimAgedToolResults" + tick + " in agent", path: "src/agent/compaction.ts" },
			{ task: "Handle " + tick + "maxRecentToolOutputChars" + tick + " in agent", path: "src/agent/compaction.ts" },
			{ task: "Fix " + tick + "XMLHttpParser" + tick + " timeout in transport", path: "src/transport/xml-http-parser.ts" },
			{ task: "Refactor " + tick + "SQLiteStore" + tick + " in storage", path: "src/storage/sqlite-store.ts" },
			{ task: "Debug " + tick + "TUIApp" + tick + " startup in tui", path: "src/tui/tui-app.tsx" },
			{ task: "Stack trace ./src/agent/compaction.ts:412:18", path: "src/agent/compaction.ts" },
			{ task: "Compiler error src/agent/engine.ts(104,5)", path: "src/agent/engine.ts" },
		];
		const files = {
			"src/agent/alpha.ts": "export const agentState = true;\n",
			"src/agent/compaction.ts": "export function trimAgedToolResults() {}\nexport const maxRecentToolOutputChars = 500;\n",
			"src/agent/engine.ts": "export function startEngine() {}\n",
			"src/agent/helper.ts": "export function helper() {}\n",
			"src/transport/xml-http-parser.ts": "export class XMLHttpParser {}\n",
			"src/storage/sqlite-store.ts": "export class SQLiteStore {}\n",
			"src/tui/tui-app.tsx": "export class TUIApp {}\n",
			"src/ui/dialog.ts": "export class Dialog {}\n",
		};
		const identifiers = extractTaskTokens(tasks[0]!.task);
		for (const token of ["trimAgedToolResults", "trim", "aged", "tool", "results"]) {
			expect(identifiers.codeTokens).toContain(token);
		}
		const acronym = extractTaskTokens(tasks[2]!.task);
		for (const token of ["xml", "http", "parser"]) expect(acronym.codeTokens).toContain(token);
		expect(extractTaskTokens(tasks[3]!.task).codeTokens).toContain("sqlite");
		expect(extractTaskTokens(tasks[5]!.task).pathTokens).toContain("src/agent/compaction.ts");
		expect(extractTaskTokens(tasks[6]!.task).pathTokens).toContain("src/agent/engine.ts");
		expect(extractTaskTokens(null as unknown as string).rawTokens).toEqual([]);

		withFiles(files, (cwd, names) => {
			let hits = 0;
			for (const { task, path } of tasks) {
				const result = localizeTask({ cwd, task, fileList: names, limit: 3 });
				if (result.candidates[0]?.path === path) hits++;
				expect(result.candidates[0]?.path).toBe(path);
				expect(result.formattedGuide).not.toContain("—");
			}
			console.log("GEN-025 localization accuracy: backtickAcronymStackRecallAt1=" +
				hits + "/" + tasks.length + " (" + (100 * hits / tasks.length).toFixed(1) + "%)");
			expect(hits).toBe(tasks.length);
		});
	});

	it("rescues the actual declared function from beyond the lexical top 3", () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 10; i++) {
			files["src/agent/a" + String(i).padStart(2, "0") + ".ts"] =
				"const result = parseToolResultTrimMode(opts);\nexport function unrelated" + i + "() {}\n";
		}
		files["src/agent/compaction.ts"] =
			"export function parseToolResultTrimMode(opts: unknown) { return opts; }\n" +
			"const result = parseToolResultTrimMode({});\n";
		for (let i = 0; i < 4; i++) {
			files["src/agent/z" + String(i).padStart(2, "0") + ".ts"] = "export function idle" + i + "() {}\n";
		}
		withFiles(files, (cwd, names) => {
			const task = "fix parseToolResultTrimMode in agent";
			const before = localizeTask({ cwd, task, fileList: names, limit: 3, inspectSymbols: false });
			expect(before.candidates.some((candidate) => candidate.path === "src/agent/compaction.ts")).toBe(false);
			const result = localizeTask({ cwd, task, fileList: names, limit: 3 });
			const winner = result.candidates[0];
			expect(winner?.path).toBe("src/agent/compaction.ts");
			expect(winner?.symbolHints?.some((hint) => hint.includes("parseToolResultTrimMode"))).toBe(true);
			expect(winner?.symbolHints?.some((hint) => hint.includes(": result"))).toBe(false);
			const spurious = findSymbolHints(join(cwd, "src/agent/a00.ts"), ["parseToolResultTrimMode"]);
			expect(spurious).toEqual([]);
			console.log("GEN-025 localization accuracy: symbolRerankRescued=" +
				String(winner?.path === "src/agent/compaction.ts") + ", buriedRankBefore=>3, rankAfter=1, files=15");
		});
	});

	it("distinguishes test intent, lexical boundaries, and diverse query terms", () => {
		const files = {
			"src/agent/compaction.ts": "export function compact() {}\n",
			"src/agent/compaction.test.ts": "export const testCompaction = true;\n",
			"src/agent/compaction-trim.test.ts": "export function trimOverflowTest() {}\n",
			"src/core/log.ts": "export function log() {}\n",
			"src/ui/dialog.ts": "export function renderDialog() {}\n",
			"src/agent/context-window.ts": "export function estimateContextWindow() {}\n",
			"src/agent/agent.ts": "export class Agent {}\n",
		};
		withFiles(files, (cwd, names) => {
			const source = localizeTask({
				cwd, fileList: names, task: "fix compaction overflow", limit: 3, inspectSymbols: false,
			});
			expect(source.candidates[0]?.path).toBe("src/agent/compaction.ts");
			const tests = localizeTask({
				cwd, fileList: names, task: "fix failing compaction-trim.test.ts", limit: 3, inspectSymbols: false,
			});
			expect(tests.candidates[0]?.path).toBe("src/agent/compaction-trim.test.ts");
			const testIntent = localizeTask({
				cwd, fileList: names, task: "fix compaction tests", limit: 3, inspectSymbols: false,
			});
			expect(testIntent.candidates[0]?.path).toMatch(/\.test\.ts$/);

			expect(scoreFileCandidate("src/core/log.ts", [], ["log"]).score).toBeGreaterThan(
				scoreFileCandidate("src/ui/dialog.ts", [], ["log"]).score,
			);
			expect(scoreFileCandidate("src/agent/context-window.ts", [], ["context", "window", "threshold"]).score)
				.toBeGreaterThan(scoreFileCandidate("src/agent/agent.ts", [], ["context", "window", "threshold"]).score);
			const boundary = localizeTask({ cwd, fileList: names, task: "log", inspectSymbols: false });
			expect(boundary.candidates[0]?.path).toBe("src/core/log.ts");
			const diverse = localizeTask({
				cwd, fileList: names, task: "context window threshold", inspectSymbols: false,
			});
			expect(diverse.candidates[0]?.path).toBe("src/agent/context-window.ts");
			console.log("GEN-025 localization accuracy: testIntentPrecision=3/3, boundaryDiversityPrecision=2/2");
		});
	});

	it("matches declarations rather than RHS usage across languages and stays below 50 ms on 200 files", () => {
		withFiles({
			"languages.ts": [
				"export default async function resolveCompactionThreshold() {}",
				"const result = resolveCompactionThreshold();",
				"export class CompactionEngine {",
				"  public async trimAgedToolResults(): Promise<void> {}",
				"}",
				"export interface ThresholdOptions {}",
				"export type XMLConfig = {};",
				"export enum StoreMode { Fast }",
				"def pythonParser():",
				"pub fn rustParser() {}",
				"pub struct RustWorker {}",
				"func (g *GoParser) GoParserMethod() {}",
				"type GoContainer struct {}",
			].join("\n"),
		}, (cwd) => {
			const path = join(cwd, "languages.ts");
			const hints = findSymbolHints(path, ["threshold", "trimAgedToolResults"]);
			expect(hints.some((hint) => hint.includes("resolveCompactionThreshold"))).toBe(true);
			expect(hints.some((hint) => hint.includes("trimAgedToolResults"))).toBe(true);
			expect(hints.some((hint) => hint.includes(": result"))).toBe(false);
			for (const token of ["ThresholdOptions", "XMLConfig", "StoreMode", "pythonParser",
				"rustParser", "RustWorker", "GoParserMethod", "GoContainer"]) {
				expect(findSymbolHints(path, [token]).some((hint) => hint.includes(token))).toBe(true);
			}
		});

		const files: Record<string, string> = {};
		for (let i = 0; i < 200; i++) {
			const name = "src/agent/module-" + String(i).padStart(3, "0") + ".ts";
			files[name] = "export function worker" + i + "() { return " + i + "; }\n";
		}
		withFiles(files, (cwd, names) => {
			const opts = { cwd, fileList: names, task: "fix worker017 in agent", inspectSymbols: true, limit: 4 };
			localizeTask(opts);
			const runs: number[] = [];
			for (let i = 0; i < 3; i++) {
				const start = performance.now();
				const result = localizeTask(opts);
				runs.push(performance.now() - start);
				expect(result.candidates.length).toBeGreaterThan(0);
			}
			const bestMs = Math.min(...runs);
			console.log("GEN-025 localization accuracy: fileCount=200, symbolInspection=true, " +
				"bestLocalizeMs=" + bestMs.toFixed(3) + ", runsMs=" + runs.map((n) => n.toFixed(3)).join(","));
			expect(bestMs).toBeLessThan(50);
		});
	});
});
