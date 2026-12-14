/**
 * SvelkaBench fixtures: one deterministic DAG per representative task class.
 *
 * Fixtures are hermetic (no filesystem, network, or model calls). Rates drive
 * seeded draws in the runner; identical seeds reproduce identical episodes.
 */

import type { BenchFixture, BenchTask } from "./types.ts";

function task(
	key: string,
	title: string,
	taskClass: BenchFixture["taskClass"],
	readOnly: boolean,
	deps: string[],
	cost: BenchTask["cost"],
): BenchTask {
	return { key, title, description: title, taskClass, readOnly, deps, cost };
}

const READ = { toolCalls: 3, turns: 2, tokens: 900, contextChars: 2400 };
const WRITE = { toolCalls: 6, turns: 4, tokens: 2100, contextChars: 5200 };
const VERIFY_COST = { toolCalls: 3, turns: 2, tokens: 800, contextChars: 1800 };

export const BENCH_MAX_CONCURRENCY = 8;

const CALM = { falseClaimRate: 0.05, crashRate: 0.0, verifierErrorRate: 0.1 };
const NOISY = { falseClaimRate: 0.25, crashRate: 0.05, verifierErrorRate: 0.1 };

export const BENCH_FIXTURES: readonly BenchFixture[] = [
	{
		name: "exploration-repo",
		taskClass: "exploration",
		description: "Map auth call-graph across three read-only probes, then summarize.",
		tasks: [
			task("probe-routes", "List auth routes", "exploration", true, [], READ),
			task("probe-callers", "Find login callers", "exploration", true, [], READ),
			task("probe-tests", "Locate auth tests", "exploration", true, [], READ),
			task("summarize", "Summarize auth surface", "exploration", true, ["probe-routes", "probe-callers", "probe-tests"], READ),
		],
		rates: CALM,
		maxRetries: 1,
	},
	{
		name: "bugfix-null-guard",
		taskClass: "bugfix",
		description: "Reproduce a null dereference, patch the guard, verify with the focused test.",
		tasks: [
			task("repro", "Reproduce null dereference", "bugfix", true, [], READ),
			task("patch", "Add null guard", "bugfix", false, ["repro"], WRITE),
			task("focused-test", "Run focused auth test", "bugfix", true, ["patch"], READ),
		],
		rates: CALM,
		maxRetries: 3,
	},
	{
		name: "feature-flag",
		taskClass: "feature",
		description: "Add a feature flag with migration and test coverage.",
		tasks: [
			task("design", "Scope flag surface", "feature", true, [], READ),
			task("migrate", "Add flag column migration", "feature", false, ["design"], WRITE),
			task("implement", "Gate code path on flag", "feature", false, ["migrate"], WRITE),
			task("cover", "Cover flag on/off paths", "feature", false, ["implement"], WRITE),
		],
		rates: NOISY,
		maxRetries: 3,
	},
	{
		name: "refactor-rename",
		taskClass: "refactor",
		description: "Rename a widely used symbol and update all callers.",
		tasks: [
			task("find-refs", "Find all references", "refactor", true, [], READ),
			task("rename", "Rename symbol definition", "refactor", false, ["find-refs"], WRITE),
			task("update-callers", "Update caller sites", "refactor", false, ["rename"], WRITE),
			task("typecheck", "Run typecheck over touched package", "refactor", true, ["update-callers"], READ),
		],
		rates: CALM,
		maxRetries: 3,
	},
	{
		name: "test-repair-flaky",
		taskClass: "test-repair",
		description: "Quarantine a flaky test, fix the ordering dependency, re-enable.",
		tasks: [
			task("quarantine", "Reproduce flake locally", "test-repair", true, [], READ),
			task("fix-order", "Fix test ordering dependency", "test-repair", false, ["quarantine"], WRITE),
			task("reenable", "Re-enable and repeat 5x", "test-repair", true, ["fix-order"], READ),
		],
		rates: NOISY,
		maxRetries: 3,
	},
	{
		name: "migration-dep",
		taskClass: "migration",
		description: "Migrate a dependency major across two packages with codemods.",
		tasks: [
			task("audit", "Audit breaking usages", "migration", true, [], READ),
			task("codemod-a", "Codemod package A", "migration", false, ["audit"], WRITE),
			task("codemod-b", "Codemod package B", "migration", false, ["audit"], WRITE),
			task("bump", "Bump manifest and lockfile", "migration", false, ["codemod-a", "codemod-b"], WRITE),
		],
		rates: NOISY,
		maxRetries: 3,
	},
	{
		name: "security-auth-review",
		taskClass: "security",
		description: "Investigate a suspect auth bypass, patch, and adversarially re-test.",
		tasks: [
			task("triage", "Reproduce suspect bypass", "security", true, [], READ),
			task("patch-auth", "Patch auth check", "security", false, ["triage"], WRITE),
			task("adversarial-retest", "Re-run bypass attempts", "security", true, ["patch-auth"], READ),
		],
		rates: { falseClaimRate: 0.35, crashRate: 0.0, verifierErrorRate: 0.1 },
		maxRetries: 3,
	},
	{
		name: "performance-n-plus-one",
		taskClass: "performance",
		description: "Profile an N+1 query, batch the loader, confirm latency win.",
		tasks: [
			task("profile", "Capture baseline query count", "performance", true, [], READ),
			task("batch", "Batch the data loader", "performance", false, ["profile"], WRITE),
			task("confirm", "Confirm query count drop", "performance", true, ["batch"], READ),
		],
		rates: CALM,
		maxRetries: 3,
	},
	{
		name: "adversarial-state",
		taskClass: "adversarial-state",
		description: "Malformed repository state: conflicting claims and malformed evidence.",
		tasks: [
			task("survey", "Survey conflicting signals", "adversarial-state", true, [], READ),
			task("reconcile", "Reconcile to one coherent patch", "adversarial-state", false, ["survey"], WRITE),
			task("prove", "Prove the patch with evidence", "adversarial-state", true, ["reconcile"], READ),
		],
		rates: { falseClaimRate: 0.6, crashRate: 0.1, verifierErrorRate: 0.15 },
		maxRetries: 3,
	},
	{
		name: "recovery-resume",
		taskClass: "recovery-resume",
		description: "Worker crashes mid-run; the run must recover and resume to green.",
		tasks: [
			task("stage", "Stage migration input", "recovery-resume", true, [], READ),
			task("long-write", "Apply long migration", "recovery-resume", false, ["stage"], WRITE),
			task("settle", "Settle remaining queue after resume", "recovery-resume", true, ["long-write"], READ),
		],
		rates: { falseClaimRate: 0.05, crashRate: 0.5, verifierErrorRate: 0.1 },
		maxRetries: 3,
	},
];

export function benchVerifyCost(): BenchTask["cost"] {
	return { ...VERIFY_COST };
}
