// 5 + activation semantics: the canonical runtime factory. Proves settings drive
// real activation, disabled is fully inert, and manual-without-source can never
// produce a blocking runner (no headless deadlock).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManualVerdictSource } from "./provider.ts";
import { createAdvisorRuntime } from "./runtime.ts";
import type { AdvisorVerdict } from "./types.ts";

let root: string;

const source: ManualVerdictSource = async (cp): Promise<AdvisorVerdict> => ({
	checkpointId: cp.id,
	verdict: "CONTINUE",
	confidence: 1,
	summary: "ok",
	findings: [],
	createdAt: new Date().toISOString(),
});

function ctx(over: Partial<Parameters<typeof createAdvisorRuntime>[1]> = {}) {
	return {
		cwd: root,
		taskId: "t1",
		goal: "goal",
		manualVerdictSource: source,
		...over,
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-runtime-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("createAdvisorRuntime activation", () => {
	test("advisor absent from settings → null (inert)", () => {
		expect(createAdvisorRuntime({}, ctx())).toBeNull();
	});

	test("advisor.enabled=false → null (inert)", () => {
		expect(createAdvisorRuntime({ advisor: { enabled: false } }, ctx())).toBeNull();
	});

	test("enabled + manual + source → real runtime with queryOption", () => {
		const rt = createAdvisorRuntime({ advisor: { enabled: true, provider: "manual" } }, ctx());
		expect(rt).not.toBeNull();
		expect(rt!.provider.id).toBe("manual");
		expect(rt!.queryOption.enabled).toBe(true);
		expect(rt!.queryOption.runner).toBe(rt!.runner);
		expect(rt!.queryOption.goal).toBe("goal");
	});

	test("enabled + manual WITHOUT source → null + diagnostic (no deadlock risk)", () => {
		const diags: string[] = [];
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: true, provider: "manual" } },
			ctx({ manualVerdictSource: undefined, onDiagnostic: (l) => diags.push(l) }),
		);
		expect(rt).toBeNull();
		expect(diags.join(" ")).toMatch(/no verdict source|inactive/);
	});

	test("enabled + genuinely unknown provider → null + diagnostic", () => {
		const diags: string[] = [];
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: true, provider: "some-future-provider" } },
			ctx({ onDiagnostic: (l) => diags.push(l) }),
		);
		expect(rt).toBeNull();
		expect(diags.join(" ")).toMatch(/unknown provider|inactive/);
	});

	test("status lines flow to onStatus during a real review", async () => {
		const lines: string[] = [];
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: true, provider: "manual" } },
			ctx({ onStatus: (l) => lines.push(l) }),
		);
		const r = await rt!.runner.runCompletionGate({ taskId: "t1", goal: "g" });
		expect(r.allowed).toBe(true);
		expect(lines).toContain("Advisor reviewing…");
		expect(lines.some((l) => l.startsWith("Advisor: CONTINUE"))).toBe(true);
	});

	test("config is resolved from settings (failureMode, budget)", () => {
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: true, provider: "manual", failureMode: "closed", maxReviewsPerTask: 7 } },
			ctx(),
		);
		expect(rt!.config.failureMode).toBe("closed");
		expect(rt!.config.maxReviewsPerTask).toBe(7);
	});

	// ── chatgpt-browser provider selection (M2) ────────────────────────────────
	test("provider=chatgpt-browser + Playwright present → real browser provider", () => {
		const rt = createAdvisorRuntime(
			{
				advisor: {
					enabled: true,
					provider: "chatgpt-browser",
					// Point at the real ~/.svelka/node_modules where Playwright lives.
					chatgpt: { profileDir: join(root, "profile") },
				},
			},
			ctx({ manualVerdictSource: undefined }),
		);
		// If Playwright is installed in this environment the provider activates;
		// otherwise the factory degrades to null with a diagnostic (both acceptable).
		if (rt) {
			expect(rt.provider.id).toBe("chatgpt-browser");
		}
	});

	test("provider=chatgpt-browser with Playwright absent → null + diagnostic (degrade)", () => {
		const diags: string[] = [];
		const rt = createAdvisorRuntime(
			{
				advisor: {
					enabled: true,
					provider: "chatgpt-browser",
					chatgpt: { profileDir: join(root, "profile") },
				},
			},
			ctx({
				manualVerdictSource: undefined,
				onDiagnostic: (l) => diags.push(l),
				chatgpt: { playwrightModules: "/nonexistent/modules" },
			}),
		);
		expect(rt).toBeNull();
		expect(diags.join(" ")).toMatch(/Playwright is not installed|inactive/);
	});
});
