import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { encodeCwd } from "../session/jsonl-store.ts";
import {
	emptyWorkState,
	loadWorkState,
	renderWorkState,
	saveWorkState,
	workStatePath,
} from "../agent/workstate.ts";
import { updateWorkStateTool } from "../tools/update-workstate.ts";

const TEST_CWD = `/private/tmp/workstate-test-${process.pid}`;

// The code under test resolves its root through runtimeHome() (env-driven),
// not homedir(). Pinning the env keeps every case inside a throwaway home and
// stops this file from writing into the operator's real ~/.svelka while the
// parallel harness runs alongside files that mutate the same variable.
let HOME = "";
const prevRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const prevNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;

beforeEach(() => {
	HOME = mkdtempSync(join(tmpdir(), "svelka-workstate-home-"));
	process.env.SVELKA_RUNTIME_HOME = HOME;
	// nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
	// shadow the temp home and route the store to the real ~/.nakata.
	process.env.NAKATA_RUNTIME_HOME = HOME;
	rmSync(join(HOME, ".svelka", "projects", encodeCwd(TEST_CWD)), {
		recursive: true,
		force: true,
	});
});

afterEach(() => {
	rmSync(HOME, { recursive: true, force: true });
	if (prevRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevRuntimeHome;
	if (prevNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataRuntimeHome;
});

describe("workstate store", () => {
	test("empty state looks empty", () => {
		const s = emptyWorkState();
		expect(s.objective).toBe("");
		expect(s.workState.completed).toEqual([]);
		expect(renderWorkState(s)).toBe("(no work state recorded yet)");
	});

	test("save then load round-trips all fields", () => {
		const saved = saveWorkState(TEST_CWD, {
			objective: "Ship the work-state tool",
			importantDetails: ["project-scoped state summary", "project-scoped JSON"],
			workState: {
				completed: ["fix ran", "typecheck clean"],
				active: ["write tests"],
				blocked: ["waiting on verify"],
			},
			nextMove: "run verify + build",
			relevantFiles: ["src/agent/workstate.ts", "src/tools/update-workstate.ts"],
		});
		expect(saved.updatedAt).toBeTruthy();
		// verify persistence by reading straight from disk
		const raw = JSON.parse(readFileSync(workStatePath(TEST_CWD), "utf8"));
		expect(raw.objective).toBe("Ship the work-state tool");
		expect(raw.workState.active).toEqual(["write tests"]);

		const loaded = loadWorkState(TEST_CWD);
		expect(loaded.objective).toBe("Ship the work-state tool");
		expect(loaded.importantDetails).toEqual([
			"project-scoped state summary",
			"project-scoped JSON",
		]);
		expect(loaded.workState).toEqual({
			completed: ["fix ran", "typecheck clean"],
			active: ["write tests"],
			blocked: ["waiting on verify"],
		});
		expect(loaded.nextMove).toBe("run verify + build");
		expect(loaded.relevantFiles).toHaveLength(2);
		expect(loaded.updatedAt).toBe(saved.updatedAt);
	});

	test("corrupt file falls back to empty", () => {
		rmSync(workStatePath(TEST_CWD), { force: true });
		const dir = join(HOME, ".svelka", "projects", encodeCwd(TEST_CWD));
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "workstate.json"), "{not json", "utf8");
		const loaded = loadWorkState(TEST_CWD);
		expect(loaded.objective).toBe("");
		expect(loaded.workState.active).toEqual([]);
	});
});

describe("renderWorkState", () => {
	test("renders all sections when present", () => {
		const out = renderWorkState({
			objective: "O",
			importantDetails: ["D1", "D2"],
			workState: { completed: ["C"], active: ["A"], blocked: ["B"] },
			nextMove: "N",
			relevantFiles: ["f.ts"],
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		expect(out).toContain("Objective:         O");
		expect(out).toContain("Detail:            D1");
		expect(out).toContain("Active:            A");
		expect(out).toContain("Completed:         C");
		expect(out).toContain("Blocked:           B");
		expect(out).toContain("Next move:         N");
		expect(out).toContain("Relevant file:     f.ts");
		expect(out).toContain("Last updated:");
	});
});

function runTool(input: Record<string, unknown>, cwd: string) {
	const ctx = {
		cwd,
		env: {},
		readFileState: new Map(),
	};
	return updateWorkStateTool.execute(input, ctx as never);
}

describe("UpdateWorkState tool", () => {
	test("partial update merges with existing state", async () => {
		await runTool(
			{
				objective: "Build work state",
				workState: { active: ["core"] },
				nextMove: "test merge",
			},
			TEST_CWD,
		);
		const res = await runTool(
			{
				workState: { completed: ["core done"] },
				relevantFiles: ["src/agent/workstate.ts"],
			},
			TEST_CWD,
		);
		expect(res.isError).toBeUndefined();
		const loaded = loadWorkState(TEST_CWD);
		// untouched fields survive the second call
		expect(loaded.objective).toBe("Build work state");
		expect(loaded.nextMove).toBe("test merge");
		// sent fields replace
		expect(loaded.workState.active).toEqual(["core"]);
		expect(loaded.workState.completed).toEqual(["core done"]);
		expect(loaded.relevantFiles).toEqual(["src/agent/workstate.ts"]);
	});

	test("empty array clears a list, empty string clears text", async () => {
		await runTool(
			{
				objective: "will be cleared",
				workState: { active: ["a"], blocked: ["b"] },
				nextMove: "",
			},
			TEST_CWD,
		);
		const res = await runTool(
			{ workState: { active: [] }, importantDetails: [] },
			TEST_CWD,
		);
		expect(res.isError).toBeUndefined();
		const loaded = loadWorkState(TEST_CWD);
		expect(loaded.workState.active).toEqual([]);
		expect(loaded.workState.blocked).toEqual(["b"]);
		expect(loaded.workState.completed).toEqual([]);
		expect(loaded.importantDetails).toEqual([]);
	});

	test("returns rendered state to the model", async () => {
		const res = await runTool(
			{ objective: "Verified objective", nextMove: "next" },
			TEST_CWD,
		);
		expect(res.content).toContain("Objective:");
		expect(res.content).toContain("Verified objective");
		expect(res.content).toContain("Next move:");
	});

	test("rejects malformed workState", async () => {
		const res = await runTool(
			{ workState: "not-an-object" },
			TEST_CWD,
		);
		expect(res.isError).toBe(true);
		const res2 = await runTool({ workState: { completed: "nope" } }, TEST_CWD);
		// non-array value for completed: treated as "not sent", not an error
		expect(res2.isError).toBeUndefined();
		const loaded = loadWorkState(TEST_CWD);
		expect(loaded.workState.completed).toEqual([]);
	});
});