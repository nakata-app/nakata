import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLearningExecution, recordLearningExposure } from "./learning-runtime.ts";

test("development evidence is refreshed between queries, scoped to the project and relevant to the task", () => {
	const root = mkdtempSync(join(tmpdir(), "development-retrieval-"));
	try {
		const cwd = join(root, "project");
		const home = join(root, "home");
		const dir = join(cwd, ".svelka", "learning");
		mkdirSync(dir, { recursive: true });
		mkdirSync(join(cwd, "src"));
		const options = { cwd, home, task: "Repair stream parser Unicode boundaries" };
		expect(prepareLearningExecution(options).selected).toEqual([]);
		writeFileSync(join(dir, "development-lessons.md"), "# Development lessons\n\n## parser candidate\nPreserve Unicode boundaries in the stream parser. Checks: bun test parser.test.ts. Report: run-1.\n");
		const receipt = prepareLearningExecution(options);
		expect(receipt.selected.map(item => item.source)).toEqual(["development"]);
		expect(receipt.promptSection).toContain("Unicode boundaries");
		expect(receipt.promptSection).toContain("not applied to the main checkout");
		expect(() => recordLearningExposure({ home, receipt })).not.toThrow();
		expect(prepareLearningExecution({ ...options, cwd: join(cwd, "src") }).selected.length).toBe(1);
		expect(prepareLearningExecution({ ...options, cwd: join(root, "other") }).selected).toEqual([]);
		expect(prepareLearningExecution({ ...options, task: "hello" }).selected).toEqual([]);
		writeFileSync(join(dir, "development-lessons.md"), `# Development lessons\n\n## parser correction\n- Evidence: ${"long-report-path/".repeat(70)}\n- Goal: Repair the Unicode stream parser\n- Lesson: Preserve a trailing surrogate.\n`);
		const updated = prepareLearningExecution(options);
		expect(updated.promptSection).toContain("trailing surrogate");
		expect(updated.selected[0]?.contentHash).not.toBe(receipt.selected[0]?.contentHash);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
