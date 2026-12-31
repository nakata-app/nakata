// Run the full deterministic smoke battery with bounded parallelism, a
// per-suite deadline, live progress, and an aggregate result.
// These suites are hermetic (no network, no model): they use mock servers,
// fake recorders, and temp dirs. The live wave-0 round-trip (scripts/smoke.ts,
// needs a provider key) is intentionally excluded so `bun test` stays reliable.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedMemoryEnv } from "./isolated-memory-env.ts";
import {
	collectTestFiles,
	runCommand,
	runSuites,
	type SuiteResult,
} from "./test-runner.ts";

if (!process.env.SVELKA_WIRE_BIN) {
	for (const candidate of [
		join(homedir(), ".svelka", "wire", "wire"),
		join(homedir(), ".nakata", "wire", "wire"),
		join(homedir(), "bin", "wire"),
		resolve(import.meta.dir, "../../wire/target/release/wire"),
	]) {
		if (existsSync(candidate)) {
			process.env.SVELKA_WIRE_BIN = candidate;
			break;
		}
	}
}

if (!process.env.NAKATA_EXECUTION_GUARD_BIN) {
	for (const candidate of [
		join(homedir(), "bin", "nakata-execution-guard"),
		join(homedir(), ".nakata", "bin", "nakata-execution-guard"),
	]) {
		if (existsSync(candidate)) {
			process.env.NAKATA_EXECUTION_GUARD_BIN = candidate;
			break;
		}
	}
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 120_000;
const SERIAL_SUITES = new Set([
	// Compiles and launches a disposable native binary. Under the parallel lane,
	// concurrent compile-heavy suites can make Bun fail before the outfile is
	// created; the exact suite is green standalone. Keep this end-to-end build
	// assertion intact but give it the existing exclusive process-heavy lane.
	"smoke-fresh-install-dogfood.ts",
	// Asserts that regular progress resets a short idle timer. CPU contention
	// from other suites can delay its synthetic progress events and create a
	// false timeout, so it needs an exclusive timing lane.
	"smoke-director-zeus.ts",
	// Passes standalone (67/0) every time, in isolation and locally, but drops
	// exactly one check's output under ubuntu-latest's 4-vCPU concurrency
	// (CI runs 2026-07-24: 30094639577, 30095144088, both "65 passed, 1
	// failed" with no FAIL line ever captured, a truncated child stdout
	// buffer under load, not a real assertion failure). Exclusive lane avoids
	// the race instead of chasing a spawn/pipe timing bug upstream.
	"smoke-multiprovider.ts",
	// Spawns 32 concurrent hook subprocesses to prove the proof-chain store is
	// lost-update-free. In isolation (serial lane) it is 100% green, but in the
	// 4-vCPU parallel phase its process storm starves neighbours' stdin/pipe
	// delivery: ~3% of full-suite runs report "31/32" with all exits 0 and no
	// FAIL line, and the store itself never loses an update when exercised
	// directly (verified: 55+ trials of pushOp+recordCommitIntent under git load,
	// zero loss; a mkdir-lock counter probe serialized 32/32 every time). The
	// same storm also perturbs director-zeus's idle timer. An exclusive lane
	// removes the storm from the parallel phase and fixes both flakes at once,
	// without weakening the 32-way concurrency assertion.
	"smoke-proof-store-concurrency.ts",
	// The three suites below are 100% green standalone (verified 3/3 back-to-back
	// each) but report a bare "FAILED" with no captured assertion line in the
	// 4-vCPU parallel phase: their child stdout is truncated under load, the same
	// pipe-delivery race documented above (not a real assertion failure). An
	// exclusive lane removes the truncation without touching their assertions.
	"smoke-status-command.ts",
	// Spawns two real socket listeners and drives a durable ask → ack → working
	// → answered round trip with waitFor deadlines; process-heavy, keep it in
	// the exclusive lane.
	"smoke-wire-lifecycle-runtime.ts",
	// Spawns a real mock language server (`bun scripts/mock-lsp-server.ts`) and
	// drives navigation requests through the LSP client's request timeout. Green
	// standalone (42/42, 2/2 back-to-back) but the four nav checks failed once
	// in the parallel phase when the mock's bun startup outlived the timeout
	// under a loaded 8GB box.
	"smoke-lsp.ts",
	// Drives the real TUI through a PTY and waits for a disposable background
	// listener to become observable before exercising signal/keypress teardown.
	// It is deterministically green standalone (31/31), but parallel process
	// pressure can delay listener startup past its assertion window. Keep the
	// lifecycle assertions unchanged and give the suite the existing exclusive
	// process/timing lane rather than weakening its deadlines.
	"smoke-tui-pty-lifecycle.ts",
]);

const SUITES = [
	"smoke-subtitle.ts",
	"smoke-subtitle-asr.ts",
	"smoke-subtitle-mux.ts",
	"smoke-subtitle-translate.ts",
	"smoke-subtitle-download.ts",
	"smoke-subtitle-pipeline.ts",
	"smoke-subtitle-command.ts",
	"smoke-subtitle-counted-chars.ts",
	"smoke-subtitle-layout.ts",
	"smoke-subtitle-ass.ts",
	"smoke-localmt.ts",
	"smoke-vision-guard.ts",
	"smoke-input-guard.ts",
	"smoke-vision-map.ts",
	"smoke-orchestration-tools.ts",
	"smoke-skills.ts",
	"smoke-commands.ts",
	"smoke-tool-contract.ts",
	"smoke-telegram-plain.ts",
	"smoke-artifacts.ts",
	"smoke-docs-command-sync.ts",
	"smoke-fresh-install-dogfood.ts",
	"smoke-hooks.ts",
	"smoke-hooks-integration.ts",
	"smoke-mcp.ts",
	"smoke-lsp.ts",
	"smoke-memory.ts",
	"smoke-shadow.ts",
	"smoke-stream-json.ts",
	"smoke-taint.ts",
	"smoke-findings.ts",
	"smoke-freeze-guards.tsx",
	"smoke-tui-command-routing.ts",
	"smoke-tui-exit-cleanup.ts",
	"smoke-tui-pty-lifecycle.ts",
	"smoke-tui-model-picker-ping-ownership.ts",
	"smoke-input-delete.ts",
	"smoke-ultrathink.ts",
	"smoke-engine-thinking.ts",
	"smoke-critical-capabilities.ts",
	"smoke-steering.ts",
	"smoke-auth.ts",
	"smoke-voice.ts",
	"smoke-gateway.ts",
	"smoke-channel-gateway.ts",
	"smoke-at-mention.ts",
	"smoke-attachment-sync.ts",
	"smoke-vision-input.ts",
	"smoke-user-commands.ts",
	"smoke-session-continue.ts",
	"smoke-permission.ts",
	"smoke-shell-rules.ts",
	"smoke-automode.ts",
	"smoke-watchdog-heartbeat.ts",
	"smoke-auto-resume-scheduler.ts",
	"smoke-glob.ts",
	"smoke-write-tools.ts",
	"smoke-read-tools.ts",
	"smoke-uri-resolvers.ts",
	"smoke-webfetch.ts",
	"smoke-grep.ts",
	"smoke-provider.ts",
	"smoke-anthropic.ts",
	"smoke-oauth-abort.ts",
	"smoke-message-sanitize.ts",
	"smoke-taint-decode.ts",
	"smoke-open-url.ts",
	"smoke-bash-listener-leak.ts",
	"smoke-secret-guard.ts",
	"smoke-plugin-manager.ts",
	"smoke-truncate-surrogate.ts",
	"smoke-anchor-injection.ts",
	"smoke-notebook.ts",
	"smoke-todo.ts",
	"smoke-tasks.ts",
	"smoke-bash.ts",
	"smoke-bgbash.ts",
	"smoke-sandbox.ts",
	"smoke-session-order.ts",
	"smoke-agent.ts",
	"smoke-agent-registry.ts",
	"smoke-send-message.ts",
	"smoke-subagent-race.ts",
	"smoke-structured-output.ts",
	"smoke-json-schema.ts",
	"smoke-best-of-n.ts",
	"smoke-model-picker-nav.ts",
	"smoke-model-switch.ts",
	"smoke-wire.ts",
	"smoke-wire-lifecycle-runtime.ts",
	"smoke-wire-listener.ts",
	"smoke-director-zeus.ts",
	"smoke-workflow-runtime.ts",
	"smoke-parallel-tools.ts",
	"smoke-doom-loop.ts",
	"smoke-retry.ts",
	"smoke-fallback.ts",
	"smoke-credential-pool.ts",
	"smoke-profiles.ts",
	"smoke-compaction.ts",
	"smoke-recap.ts",
	"smoke-dogfood-wave2.ts",
	"smoke-verification.ts",
	"smoke-kernel-attempt-execution.ts",
	"smoke-engine-harness-v1.ts",
	"smoke-evolution-default.ts",
	"smoke-evolution-store.ts",
	"smoke-proof-hook-runner.ts",
	"smoke-proof-store-concurrency.ts",
	"smoke-correction-compiler.ts",
	"smoke-correction-integration.ts",
	"smoke-remember-preference.ts",
	"smoke-browser-automation.ts",
	"smoke-product-surfaces.ts",
	"smoke-react-lifecycle.ts",
	"smoke-maxtime.ts",
	"smoke-settings.ts",
	"smoke-history.ts",
	"check-resume-history-expansion.ts",
	"smoke-vim.ts",
	"smoke-theme.ts",
	"smoke-slice-ansi.ts",
	"smoke-env-utils.ts",
	"smoke-intl.ts",
	"smoke-instruction-files.ts",
	"smoke-constants.ts",
	"smoke-exec-file.ts",
	"smoke-session-usage.ts",
	"smoke-session-store.ts",
	"smoke-docker-sandbox.ts",
	"smoke-skill-loader.ts",
	"smoke-oauth-pkce.ts",
	"smoke-tui-reducer.ts",
	"smoke-csi.ts",
	"smoke-tokenize.ts",
	"smoke-string-width.ts",
	"smoke-semver.ts",
	"smoke-ansi.ts",
	"smoke-parse-keypress.ts",
	"smoke-permissions-command.ts",
	"smoke-status-command.ts",
	"smoke-skills-registry.ts",
	"smoke-voice-config.ts",
	"smoke-voice-input.ts",
	"smoke-voice-vad.ts",
	"smoke-auth-store.ts",
	"smoke-tasks-store.ts",
	"smoke-termio-esc-dec.ts",
	"smoke-terminal-image.ts",
	"smoke-supports-hyperlinks.ts",
	"smoke-voice-audio.ts",
	"smoke-voice-wake.ts",
	"smoke-git-shared.ts",
	"smoke-system-prompt-sections.ts",
	"smoke-system-prompt-format.ts",
	"smoke-lsp-uri.ts",
	"smoke-env-shim.ts",
	"smoke-websearch.ts",
	"smoke-slashcommand.ts",
	"smoke-skill-tool.ts",
	"smoke-misc-tools.ts",
	"smoke-mode-worktree.ts",
	"smoke-models.ts",
	"sync-version.ts",
	"smoke-git-commands.ts",
	"smoke-multiprovider.ts",
	"smoke-vision.ts",
	"smoke-missing-commands.ts",
	"smoke-output-style.ts",
	"smoke-websearch-providers.ts",
	"smoke-schedule-wakeup.ts",
	"smoke-cron-create.ts",
	"smoke-cron-list-delete.ts",
	"smoke-loop-checkpoint.ts",
	"smoke-tool-parity.ts",
	"smoke-tool-registry.ts",
	"smoke-output-guard.ts",
	"smoke-ultracode.ts",
	"smoke-workflow.ts",
	"smoke-security-review.ts",
	"smoke-security.ts",
	"smoke-security-native.ts",
	"smoke-envutils.ts",
	"smoke-lsp-transport.ts",
	"smoke-recap-pure.ts",
	"smoke-mcp-claude-tier.ts",
	"smoke-btw.ts",
	"smoke-release-notes.ts",
	"smoke-terminal-setup.ts",
	"smoke-bug-command.ts",
	"smoke-ide-command.ts",
	"smoke-install-github.ts",
	"smoke-agents-command.ts",
	"smoke-rewind-stats.ts",
	"smoke-rename.ts",
	"smoke-session-repair.ts",
	"smoke-query-persist.ts",
	"smoke-upgrade.ts",
	"smoke-productization.ts",
	"smoke-cost-router.ts",
	"smoke-daily-cost.ts",
	"smoke-ci-maturity.ts",
];

const here = new URL(".", import.meta.url).pathname;

// smoke-sandbox.ts writes to homedir()-under-tmp on purpose to prove the
// seatbelt profile denies escapes outside cwd; a suite HOME lives under
// tmpdir() too, and that path IS allow-listed by the profile. Leave this one
// suite on the real HOME.
const HOME_OVERRIDE_EXEMPT = new Set(["smoke-sandbox.ts"]);

const EXTRA_SUITE_ENV: Record<string, Record<string, string>> = {};

function positiveInteger(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

process.stdout.write("\nNakata smoke battery\n");
const concurrency = positiveInteger(
	process.env.SVELKA_TEST_CONCURRENCY,
	DEFAULT_CONCURRENCY,
);
const timeoutMs = positiveInteger(
	process.env.SVELKA_TEST_TIMEOUT_MS,
	DEFAULT_TIMEOUT_MS,
);
process.stdout.write(
	`  ${SUITES.length} suites · concurrency ${concurrency} · timeout ${timeoutMs}ms\n`,
);

/** mkdtemp with the parent guaranteed: a parallel suite can remove the shared
 * temp root mid-run, and a vanished parent turns every later mkdtemp into an
 * ENOENT that masks the real suite failure. */
function safeTempDir(prefix: string): string {
	const base = tmpdir();
	mkdirSync(base, { recursive: true });
	return mkdtempSync(join(base, prefix));
}

async function runSuite(suite: string): Promise<SuiteResult> {
	const isolatedHome = HOME_OVERRIDE_EXEMPT.has(suite) ? null : safeTempDir("svelka-test-home-");
	// Per-suite TMPDIR: a suite that cleans its own temp root can no longer
	// delete a sibling's and make it fail with ENOENT.
	const isolatedTmp = isolatedHome ? join(isolatedHome, "tmp") : null;
	if (isolatedTmp) mkdirSync(isolatedTmp, { recursive: true });
	try {
		const baseEnv = isolatedHome
			? { ...process.env, HOME: isolatedHome, ...(isolatedTmp ? { TMPDIR: isolatedTmp } : {}) }
			: process.env;
		const env = isolatedMemoryEnv(EXTRA_SUITE_ENV[suite] ? { ...baseEnv, ...EXTRA_SUITE_ENV[suite] } : baseEnv);
		const result = await runCommand(["bun", "run", join(here, suite)], {
			timeoutMs,
			env,
		});
		const match = result.output.match(/(\d+)\s+passed,\s+(\d+)\s+failed/);
		return {
			suite,
			...result,
			summary: result.timedOut
				? `TIMEOUT after ${timeoutMs}ms`
				: match
					? `${match[1]} passed, ${match[2]} failed`
					: result.ok
						? "ok"
						: "FAILED",
		};
	} finally {
		if (isolatedHome) {
			rmSync(isolatedHome, { recursive: true, force: true });
		}
	}
}

const results = await runSuites(SUITES, {
	concurrency,
	serialSuites: SERIAL_SUITES,
	runSuite,
	onResult: (result) => {
		process.stdout.write(
			`  ${result.ok ? "✓" : "✗"} ${result.suite.padEnd(30)} ` +
				`${result.summary} (${result.durationMs}ms)\n`,
		);
		if (!result.ok && result.output) {
			// The console keeps a tail slice, but a suite with ~100 cases prints its
			// FAIL lines first, so the tail dropped every failing case name and the
			// gate reported "92 passed, 2 failed" with no way to tell which two.
			// Keep the whole output on disk so a red suite stays diagnosable.
			const dump = join(tmpdir(), `svelka-suite-${result.suite.replace(/[^\w.-]/g, "_")}.log`);
			writeFileSync(dump, result.output);
			process.stderr.write(`${result.output.split("\n").slice(-25).join("\n")}\n`);
			process.stderr.write(`  full suite log: ${dump}\n`);
		}
	},
});
const failed = results.filter((result) => !result.ok).length;
process.stdout.write(
	`\n${SUITES.length - failed}/${SUITES.length} suites passed.\n`,
);

// Also run every `bun test` unit file (src/**/*.test.ts[x] and scripts/**/*.test.ts[x]).
// The battery has grown to hundreds of files, so its aggregate watchdog must
// scale with the number of files instead of assuming the old small-suite runtime.
// Individual tests still retain the strict per-case timeout below; this only
// prevents a healthy full battery from being killed by its outer process budget.
process.stdout.write("\nRunning bun unit tests (src & scripts **/*.test.ts)...\n");
const unitTestFiles = [
	...collectTestFiles(join(here, "..", "src")),
	...collectTestFiles(here),
];
const defaultUnitTimeoutMs = Math.max(180_000, unitTestFiles.length * 500);
const unitTimeoutMs = positiveInteger(
	process.env.SVELKA_UNIT_TEST_TIMEOUT_MS,
	defaultUnitTimeoutMs,
);
// Bound single-process Bun heap when running ~900 unit files on an 8 GB Mac
// so swap thrashing does not trigger spurious 50ms perf/spawn timeouts.
const unitBatchSize = positiveInteger(
	process.env.SVELKA_UNIT_TEST_BATCH_SIZE,
	200,
);
// Strict per-case deadline. It was 15s, but this is a shared Mac where other
// peers run their own suites at the same time: a case that is fast in isolation
// (e.g. a shell spawn, a 500-item compile loop) can be CPU-starved past 15s
// without any real regression. 30s keeps the deadline meaningful while absorbing
// cross-peer load; genuinely hung cases still fail, just 15s later.
const unitCaseTimeoutMs = positiveInteger(
	process.env.SVELKA_UNIT_TEST_CASE_TIMEOUT_MS,
	30_000,
);
// Bun defaults to 20 simultaneously scheduled tests. On a shared Mac, large
// suites can starve 50-150ms Swarm/Bash scheduling assertions even when those
// same tests pass in isolation. Bound runner load instead of weakening tests.
// All files, cases, per-case deadlines and assertions remain unchanged.
const unitMaxConcurrency = Math.min(
	20,
	positiveInteger(process.env.SVELKA_UNIT_TEST_MAX_CONCURRENCY, 4),
);
// Files whose own workload is heavy enough that running them inside the bounded
// parallel lane starves neighbours' timing assertions on this shared Mac, even
// though every assertion (theirs and the neighbours') is correct. Measured on
// 2026-10-15: src/swarm/scale.test.ts schedules 50-200 logical agents and
// persists a run store, taking 60-90s of pure CPU on its own; inside the 4-way
// unit lane it dragged delegate-overlap, wire-bridge spawn and swarm-verifier
// cases into false timeouts. Run these first in an exclusive (concurrency 1)
// lane, the unit-test analogue of SERIAL_SUITES above; assertions unchanged.
const EXCLUSIVE_UNIT_FILES = new Set([
	"src/swarm/scale.test.ts",
	// Latency/timing-sensitive suites that measure real child startup (<40 ms)
	// or tight sub-300 ms wall-clock timer deadlines; running them alongside 4
	// heavy concurrent suites creates CPU-contention jitter without changing any
	// threshold or assertion.
	"src/cli/help.test.ts",
	"src/agent/wall-clock-budget.test.ts",
	// The system-prompt section registry is a process-wide mutable singleton.
	// These tests intentionally clear/rebuild it (or read its derived prompt)
	// to verify section composition. Running them beside other getSystemPrompt
	// tests can erase Suggestions/Tool inventory sections mid-assertion. Keep the
	// complete prompt-test group together in the serial lane; assertions remain
	// unchanged and unrelated unit suites still use bounded parallelism.
	"src/acp/taste-wiring.test.ts",
	"src/prompts/evolution-task-guidance.test.ts",
	"src/prompts/system-ask-guidance.test.ts",
	"src/prompts/system-brand.test.ts",
	"src/prompts/system-dirty-work.test.ts",
	"src/prompts/system-lean-output-style.test.ts",
	"src/prompts/system-weather.test.ts",
	// The footer badge reads process-global schedule state (session-scheduler
	// timers, wakeup-store delays, and the 5s cached persistent-cron OS scan).
	// In the 4-way parallel lane, a neighbouring suite that leaves a session
	// schedule or wakeup behind flips its base-badge/cleared assertions
	// non-deterministically (CI main fail 52835130096). Keep it in the serial
	// lane; its assertions and the neighbouring suites' remain unchanged.
	"src/tasks/schedule-badge.test.ts",
	// Real SIGSTOP/SIGTERM process-group kill assertions. Each spawns and stops
	// child process trees on tight <1.5 s deadlines; under the 4-way parallel
	// lane's CPU contention the descendant's pipe handoff or the runner's kill
	// window slips and produces a different flaky failure per full-suite run
	// (observed 2026-12-31: development-loop redirected-descendant, test-runner
	// stopped-suite group). Both are 100% green standalone; the exclusive lane
	// keeps the kill assertions intact without loosening any timing.
	"src/harness/development-loop.test.ts",
	"scripts/test-runner.test.ts",
]);
const isExclusiveUnitFile = (file: string): boolean =>
	[...EXCLUSIVE_UNIT_FILES].some((relative) => file.endsWith(relative));
const exclusiveUnitFiles = unitTestFiles.filter((file) => isExclusiveUnitFile(file));
const parallelUnitFiles = unitTestFiles.filter((file) => !isExclusiveUnitFile(file));
process.stdout.write(`  bun unit concurrency: ${unitMaxConcurrency}\n`);

async function runUnitLane(
	label: string,
	files: string[],
	concurrency: number,
): Promise<{ ok: boolean; output: string }> {
	if (files.length === 0) return { ok: true, output: "" };
	const batches: string[][] = [];
	for (let i = 0; i < files.length; i += unitBatchSize) {
		batches.push(files.slice(i, i + unitBatchSize));
	}
	process.stdout.write(
		`  bun unit ${label}: ${files.length} file(s), concurrency ${concurrency}${batches.length > 1 ? ` (${batches.length} batches of <=${unitBatchSize})` : ""}\n`,
	);
	let allOk = true;
	const outputs: string[] = [];
	const env = isolatedMemoryEnv(process.env);
	for (let idx = 0; idx < batches.length; idx++) {
		const batch = batches[idx]!;
		const batchTimeoutMs =
			batches.length === 1
				? unitTimeoutMs
				: Math.max(180_000, Math.ceil((unitTimeoutMs * batch.length) / files.length) + 60_000);
		const result = await runCommand(
			["bun", "test", "--max-concurrency", String(concurrency), "--timeout", String(unitCaseTimeoutMs), ...batch],
			{ timeoutMs: batchTimeoutMs, env },
		);
		allOk = allOk && result.ok;
		outputs.push(result.output);
		const tag = batches.length > 1 ? `[batch ${idx + 1}/${batches.length}] ` : "";
		if (result.ok) {
			process.stdout.write(`${tag}${result.output.split("\n").slice(-8).join("\n")}\n`);
			continue;
		}
		// Red batch: surface the assertion detail in the CI log itself. The old
		// tail-only print showed "(fail) case name" with no diff, forcing local
		// reproduction just to learn which expect() failed.
		const lines = result.output.split("\n");
		const failIdx = lines.findIndex((l) => l.startsWith("(fail)"));
		if (failIdx < 0) {
			process.stdout.write(`${tag}${lines.slice(-8).join("\n")}\n`);
			continue;
		}
		let detailStart = Math.max(0, failIdx - 40);
		// Expand back to the failing test's own header when bun printed it.
		for (let i = failIdx - 1; i >= detailStart; i--) {
			if (lines[i]!.startsWith("(pass)")) break;
			if (lines[i]!.includes(".test.ts:")) { detailStart = i; break; }
		}
		const detailEnd = Math.min(lines.length, failIdx + 15);
		process.stdout.write(`${tag}(failing batch detail)\n${lines.slice(detailStart, detailEnd).join("\n")}\n`);
	}
	return { ok: allOk, output: outputs.join("\n") };
}

const exclusiveLane = await runUnitLane("exclusive lane", exclusiveUnitFiles, 1);
const parallelLane = await runUnitLane("parallel lane", parallelUnitFiles, unitMaxConcurrency);
const bunTestOk = exclusiveLane.ok && parallelLane.ok;
// The tail alone names nothing when one case out of thousands fails; list
// the failing cases so a red run is diagnosable from this log.
const failedCases = [
	...new Set(
		`${exclusiveLane.output}\n${parallelLane.output}`
			.split("\n")
			.filter((line) => line.startsWith("(fail)") || line.startsWith("✗")),
	),
];
if (failedCases.length > 0) {
	process.stdout.write(`failing cases (${failedCases.length}):\n${failedCases.map((l) => `  ${l}`).join("\n")}\n`);
}
if (!bunTestOk) {
	// Keep the whole lane output so a red gate is diagnosable after the fact.
	for (const [lane, result] of [
		["exclusive", exclusiveLane],
		["parallel", parallelLane],
	] as const) {
		if (result.ok) continue;
		const dump = join(tmpdir(), `svelka-unit-${lane}-lane.log`);
		writeFileSync(dump, result.output);
		process.stdout.write(`  ${lane} lane log: ${dump}\n`);
	}
}
process.stdout.write(
	bunTestOk ? "bun unit tests passed.\n" : "bun unit tests FAILED.\n",
);

// The shell/JS script suites (`scripts/*.test.mjs`, node:test) assert the
// release gates themselves — the live-release guard's ref and rollback rules,
// build isolation. `bun test` above only globs src/**/*.test.ts, so these ran
// only when somebody remembered the header comment. A gate whose test nobody
// runs is not a gate: the 2026-11-04 ref-less live publish shipped with
// passing cases that no command would have executed.
process.stdout.write("\nRunning node:test script suites (scripts/*.test.mjs)...\n");
const scriptTestFiles = readdirSync(here)
	.filter((name) => name.endsWith(".test.mjs"))
	.sort()
	.map((name) => join(here, name));
let scriptTestsOk = true;
if (scriptTestFiles.length > 0) {
	const result = await runCommand(["node", "--test", ...scriptTestFiles], {
		timeoutMs: Math.max(120_000, scriptTestFiles.length * 30_000),
	});
	scriptTestsOk = result.ok;
	process.stdout.write(`${result.output.split("\n").slice(-8).join("\n")}\n`);
}
process.stdout.write(
	scriptTestsOk ? "script suites passed.\n" : "script suites FAILED.\n",
);

process.exit(failed === 0 && bunTestOk && scriptTestsOk ? 0 : 1);
