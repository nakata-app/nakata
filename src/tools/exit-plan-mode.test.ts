import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearModeOverride, getModeOverride, setModeOverride } from "../permission/mode.ts";
import { exitPlanModeTool } from "./exit-plan-mode.ts";

type AskFn = (q: {
	question: string;
	options: { label: string }[];
}) => Promise<string[]>;

function ctxWith(overrides: { askUser?: AskFn; cwd?: string }) {
	return {
		cwd: overrides.cwd ?? mkdtempSync(join(tmpdir(), "svelka-exitplan-")),
		askUser: overrides.askUser,
	} as never;
}

afterEach(() => clearModeOverride());

// Self-service plan mode: the model owns both entering and leaving plan mode.
// ExitPlanMode clears the override on its own and NEVER prompts the operator for
// approval — even when an askUser capability is wired and even during a real
// plan override. (The prior approval-gate behavior was removed by request.)
describe("ExitPlanMode (self-service exit, no approval gate)", () => {
	test("clears the plan override on its own during a real plan session", async () => {
		setModeOverride("plan");
		const result = await exitPlanModeTool.execute({}, ctxWith({}));
		expect(result.isError).toBeUndefined();
		expect(getModeOverride()).toBeNull();
	});

	test("does NOT call askUser even when the capability is present", async () => {
		setModeOverride("plan");
		let calls = 0;
		const result = await exitPlanModeTool.execute(
			{},
			ctxWith({
				async askUser() {
					calls++;
					// If the gate ever came back and blocked, this would keep plan mode.
					return ["Stay in plan mode"];
				},
			}),
		);
		expect(calls).toBe(0);
		expect(result.isError).toBeUndefined();
		expect(getModeOverride()).toBeNull();
	});

	test("exits silently outside a real plan override too", async () => {
		let calls = 0;
		const result = await exitPlanModeTool.execute(
			{},
			ctxWith({
				async askUser() {
					calls++;
					return ["Stay in plan mode"];
				},
			}),
		);
		expect(result.isError).toBeUndefined();
		expect(calls).toBe(0);
		expect(getModeOverride()).toBeNull();
	});

	test("a supplied plan is still persisted to .svelka/plans (side effect, not a gate)", async () => {
		process.env.SVELKA_OVERRIDE_DATE = "2026-08-22";
		try {
			setModeOverride("plan");
			const cwd = mkdtempSync(join(tmpdir(), "svelka-exitplan-"));
			const result = await exitPlanModeTool.execute(
				{ plan: "# The Plan\n1. do it" },
				ctxWith({ cwd }),
			);
			expect(result.isError).toBeUndefined();
			expect(getModeOverride()).toBeNull();
			const entries = readdirSync(join(cwd, ".svelka", "plans"));
			expect(entries.length).toBe(1);
			expect(statSync(join(cwd, ".svelka", "plans", entries[0]!)).isFile()).toBe(true);
			expect(
				readFileSync(join(cwd, ".svelka", "plans", entries[0]!), "utf8"),
			).toContain("# The Plan");
		} finally {
			delete process.env.SVELKA_OVERRIDE_DATE;
		}
	});
});
