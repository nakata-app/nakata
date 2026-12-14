import { describe, expect, test } from "bun:test";
import {
	classifyDispatch,
	dispatchNudge,
	isWorkflowBrief,
	mandatoryDispatchNudge,
	ultraDispatchNudge,
	userRequestText,
} from "./mandatory-dispatch.ts";

describe("classifyDispatch", () => {
	test("routes four+ explicit files to Fleet", () => {
		expect(
			classifyDispatch("review src/a.ts src/b.ts src/c.ts src/d.ts")?.kind,
		).toBe("fleet");
	});

	test("keeps a single-file task inline", () => {
		expect(classifyDispatch("fix src/a.ts")).toBeNull();
	});

	test("keeps a three-file task inline (below the 4-file bar)", () => {
		// Three file names alone are ordinary work, not orchestration-worthy.
		expect(classifyDispatch("open src/a.ts src/b.ts src/c.ts")).toBeNull();
	});

	test("routes broad multi-phase mutations to verified Swarm execution", () => {
		expect(
			classifyDispatch("audit the codebase, then implement and test the fix")
				?.kind,
		).toBe("swarm");
	});

	test("keeps broad read-only multi-phase review on Fleet", () => {
		expect(
			classifyDispatch("audit the codebase, then review all findings")
				?.kind,
		).toBe("fleet");
	});

	test("routes a recursive tree audit to Nest", () => {
		expect(
			classifyDispatch("recursively audit every subdir for dead code")?.kind,
		).toBe("nest");
	});

	test("routes a staged pipeline to Workflow", () => {
		expect(
			classifyDispatch("build a pipeline: verify-then-act across stages")?.kind,
		).toBe("workflow");
	});

	test("does not fire on bare prose with no complexity signal", () => {
		expect(classifyDispatch("what does this function do?")).toBeNull();
		expect(classifyDispatch("")).toBeNull();
	});
});

describe("dispatchNudge / mandatoryDispatchNudge", () => {
	test("nudge names the chosen tool and stays advisory", () => {
		const nudge = dispatchNudge({ kind: "fleet", reason: "spans 5 files" });
		expect(nudge).toContain("Fleet");
		expect(nudge).toContain("dispatch hint");
		// It must leave the door open to skip dispatch for genuinely simple work.
		expect(nudge.toLowerCase()).toContain("skip dispatch");
	});

	test("mandatoryDispatchNudge returns null for simple prompts", () => {
		expect(mandatoryDispatchNudge("fix src/a.ts")).toBeNull();
	});

	test("mandatoryDispatchNudge returns a string for complex prompts", () => {
		const nudge = mandatoryDispatchNudge(
			"migrate src/a.ts src/b.ts src/c.ts src/d.ts",
		);
		expect(typeof nudge).toBe("string");
		expect(nudge).toContain("SwarmStart");
		expect(nudge).toContain("dependsOn");
		expect(nudge).toContain("verification barriers");
	});
});

describe("ultraDispatchNudge / isWorkflowBrief", () => {
	test("ultra nudge opens with Workflow even for simple prompts", () => {
		const nudge = ultraDispatchNudge();
		expect(nudge).toContain("Workflow");
		expect(nudge).toContain("ultracode effort explicitly selected");
		expect(nudge.toLowerCase()).toContain("skip dispatch");
	});

	test("isWorkflowBrief detects /workflow and /ultracode briefs", () => {
		expect(isWorkflowBrief("You are operating in dynamic workflow mode")).toBe(true);
		expect(
			isWorkflowBrief("You are operating in ultracode mode: an adversarial multi-reviewer workflow."),
		).toBe(true);
		expect(isWorkflowBrief("## Phase 1: PLAN\nDecompose")).toBe(true);
		expect(isWorkflowBrief("<goal>\nship it\n</goal>")).toBe(true);
	});

	test("isWorkflowBrief stays false for ordinary prompts", () => {
		expect(isWorkflowBrief("fix src/a.ts")).toBe(false);
		expect(isWorkflowBrief("audit the codebase, then implement and test the fix")).toBe(false);
	});
});

test("the dispatch nudge asks the model to skip silently, never narrating the hint to the user", () => {
	const nudge = dispatchNudge({ kind: "fleet", reason: "spans several files" } as never, "refactor the auth module");
	expect(nudge).toContain("silently");
	expect(nudge).toContain("never mention it");
	expect(nudge).not.toContain("say why in one line");
});

test("harness-injected context never counts as the user's complexity", () => {
	const injected =
		'Sadece "merhaba" yaz.\n\n[compiled task context]\nEXECUTION\n- Inspect the relevant code/state before editing.\n' +
		"- Run relevant verification, then report changed files.\n\n[hook context] Internal guidance\nreview the whole repo";
	expect(mandatoryDispatchNudge(injected)).toBe(null);
	expect(userRequestText(injected)).toBe('Sadece "merhaba" yaz.');
	// a genuinely complex request still gets its nudge with context appended
	const real = "Refactor the auth module, then migrate every caller and write tests across the codebase" +
		"\n\n[compiled task context]\nTASK";
	expect(mandatoryDispatchNudge(real)).not.toBe(null);
});
