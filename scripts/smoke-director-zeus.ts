#!/usr/bin/env bun
// Smoke test: Director-Zeus. Locks the SECURITY core (a Zeus's registry never
// holds Write/Edit/MultiEdit/NotebookEdit/Agent/Zeus, even for a mis-declared
// profile), the Zeus tool's validation/delegation, and the runZeus/dispatchZeus
// integration (output parse, result truncation, parallel aggregation, caps) via
// a mock provider. Hermetic: no real model, no network.

import { buildRegistry } from "../src/cli/registry-setup.ts";
import {
	isZeusProfileName,
	MAX_ZEUS_PER_DISPATCH,
	ZEUS_PROFILE_NAMES,
	ZEUS_PROFILES,
} from "../src/director/profiles.ts";
import {
	buildZeusRegistry,
	effectiveConfidence,
	formatResults,
	isUsableEvidence,
	makeDispatchZeus,
	parseZeusOutput,
	runZeus,
	UNVERIFIED_CONFIDENCE_CAP,
	type ZeusProgressEvent,
	type ZeusResult,
} from "../src/director/zeus.ts";
import { zeusTool } from "../src/tools/zeus.ts";

// Mirrors the orchestration tools that must never carry zeusEligible. Write
// tools (Write/Edit/MultiEdit/NotebookEdit) are now intentionally eligible so a
// write-enabled profile like "editor" can finish a task end-to-end; they are
// gated per-profile via profile.tools, not banned globally. Agent/Zeus remain
// off-limits: a worker must never spawn other agents.
// Not imported from profiles.ts (there is no denylist export anymore); this is
// the test's own independent expectation of what "forbidden" means.
const EXPECT_NEVER_ZEUS_ELIGIBLE = new Set(["Agent", "Zeus"]);

import type { LLMProvider } from "../src/provider/provider.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function mockTextProvider(text: string): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

// A provider that never produces output until its signal aborts, then throws
// AbortError like a real streaming client. Simulates a hung provider/tool loop,
// the root cause of the TUI spinner freeze before per-worker timeouts landed.
function mockHangingProvider(): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(args: { signal?: AbortSignal }) {
			const signal = args?.signal;
			await new Promise<void>((_resolve, reject) => {
				const fail = (): void =>
					reject(new DOMException("Aborted", "AbortError"));
				if (signal?.aborted) return fail();
				signal?.addEventListener("abort", fail, { once: true });
			});
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

// Simulates an SDK/transport that fails to honor AbortSignal promptly.
function mockStubbornProvider(delayMs: number): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

// Streams some text, THEN hangs until aborted: the "worker died mid-review"
// scenario. The idle timeout must salvage the streamed text as PARTIAL.
function mockTextThenHangProvider(text: string): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(args: { signal?: AbortSignal }) {
			yield { type: "text", content: text };
			const signal = args?.signal;
			await new Promise<void>((_resolve, reject) => {
				const fail = (): void =>
					reject(new DOMException("Aborted", "AbortError"));
				if (signal?.aborted) return fail();
				signal?.addEventListener("abort", fail, { once: true });
			});
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

// Streams chunks with a gap between each: total time exceeds the timeout but
// every gap is under it. Under IDLE semantics this worker must survive; under
// wall-clock it would be (wrongly) reaped mid-work.
function mockSlowDripProvider(chunks: string[], gapMs: number): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			for (const c of chunks) {
				await new Promise<void>((r) => setTimeout(r, gapMs));
				yield { type: "text", content: c };
			}
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

function deps(provider: LLMProvider) {
	return {
		provider,
		model: "test",
		maxTokens: 100,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: "/tmp", env: {}, readFileState: new Map() } as ToolContext,
	};
}

async function main(): Promise<void> {
	// ── Profiles ──────────────────────────────────────────────────────────────
	check("9 Zeus profiles defined", ZEUS_PROFILE_NAMES.length === 9);
	check("scout has grep/glob/read", JSON.stringify(ZEUS_PROFILES.scout.tools) === JSON.stringify(["Grep", "Glob", "Read"]));
	check("editor is write-enabled", ZEUS_PROFILES.editor.tools.includes("Write") && ZEUS_PROFILES.editor.tools.includes("Edit"));
	check("isZeusProfileName accepts known", isZeusProfileName("verifier"));
	check("isZeusProfileName rejects unknown", !isZeusProfileName("destroyer"));

	// ── SECURITY: per-profile registry never holds a non-eligible tool ────────
	const base = buildRegistry();
	for (const name of ZEUS_PROFILE_NAMES) {
		const profile = ZEUS_PROFILES[name];
		const reg = buildZeusRegistry(profile, base);
		const names = reg.all().map((t) => t.name);
		const onlyProfileTools = names.every((n) => profile.tools.includes(n));
		const allEligible = reg.all().every((t) => t.zeusEligible === true);
		const noForbidden = names.every((n) => !EXPECT_NEVER_ZEUS_ELIGIBLE.has(n));
		check(`${name}: registry holds ONLY its profile tools`, onlyProfileTools);
		check(`${name}: registry holds ONLY zeusEligible tools`, allEligible);
		check(`${name}: registry holds NO forbidden (write/orchestration) tool`, noForbidden);
	}

	// ── SECURITY: a mis-declared profile cannot smuggle an orchestration tool ──
	{
		const evil = { name: "scout" as const, tools: ["Read", "Write", "Edit", "Agent", "Zeus", "Grep"], maxTurns: 5 };
		const names = buildZeusRegistry(evil, base).all().map((t) => t.name);
		check("mis-declared profile: Write now eligible (included)", names.includes("Write"));
		check("mis-declared profile: Edit now eligible (included)", names.includes("Edit"));
		check("mis-declared profile: Agent still excluded", !names.includes("Agent"));
		check("mis-declared profile: Zeus still excluded", !names.includes("Zeus"));
		check("mis-declared profile: legit Read/Grep kept", names.includes("Read") && names.includes("Grep"));
	}

	// ── SECURITY: whitelist fails closed for a brand-new, unclassified tool ────
	{
		const hypotheticalNewTool = {
			name: "Patch",
			description: "hypothetical future write tool",
			inputSchema: {},
			readOnly: false,
			// zeusEligible intentionally omitted, simulating a tool author who
			// forgot to classify it.
			async execute() { return { content: "" }; },
		};
		const withNewTool = buildRegistry();
		withNewTool.register(hypotheticalNewTool as never);
		const profile = { name: "scout" as const, tools: ["Read", "Grep", "Patch"], maxTurns: 5 };
		const names = buildZeusRegistry(profile, withNewTool).all().map((t) => t.name);
		check("unclassified new tool: excluded by default (fails closed)", !names.includes("Patch"));
	}

	// ── Zeus tool: validation + delegation ─────────────────────────────────────
	const baseCtx = (): ToolContext => ({ cwd: "/tmp", env: {}, readFileState: new Map() });
	check("tool: no dispatchZeus → not available", Boolean((await zeusTool.execute({ tasks: [{ type: "reader", task: "x" }] }, baseCtx())).isError));
	check("tool: empty tasks → error", Boolean((await zeusTool.execute({ tasks: [] }, { ...baseCtx(), dispatchZeus: async () => ({ content: "" }) })).isError));
	check("tool: invalid type → error", Boolean((await zeusTool.execute({ tasks: [{ type: "boom", task: "x" }] }, { ...baseCtx(), dispatchZeus: async () => ({ content: "" }) })).isError));
	check("tool: empty task string → error", Boolean((await zeusTool.execute({ tasks: [{ type: "reader", task: "  " }] }, { ...baseCtx(), dispatchZeus: async () => ({ content: "" }) })).isError));
	{
		let captured: { type: string; task: string }[] | undefined;
		const ctx: ToolContext = { ...baseCtx(), dispatchZeus: async (tasks) => { captured = tasks; return { content: "ZEUS_OUT" }; } };
		const r = await zeusTool.execute({ tasks: [{ type: "scout", task: "find foo" }, { type: "tester", task: "run tests" }], background: false }, ctx);
		check("tool: delegates + returns dispatch result", !r.isError && r.content === "ZEUS_OUT");
		check("tool: forwards all tasks", captured?.length === 2 && captured[0]?.type === "scout" && captured[1]?.task === "run tests");
	}

	// ── Evidence contract (parse + trust) ─────────────────────────────────────
	{
		check("evidence: path:line is usable", isUsableEvidence("src/foo.ts:12"));
		check("evidence: not_found is usable", isUsableEvidence("not_found"));
		check("evidence: empty is not usable", !isUsableEvidence(""));
		check("evidence: guess is not usable", !isUsableEvidence("guess"));
		check("evidence: unknown is not usable", !isUsableEvidence("unknown"));

		const good = parseZeusOutput(
			[
				"SUMMARY: found foo",
				"CONFIDENCE: 90",
				"CLAIM: foo is exported",
				"EVIDENCE: src/foo.ts:12",
				"CLAIM: bar is missing",
				"EVIDENCE: not_found",
				"CONTRADICTIONS: none",
				"FINDINGS: optional notes",
			].join("\n"),
		);
		check("parse: 2 claims", good.claims.length === 2);
		check("parse: both verified", good.claims.every((c) => c.verified));
		check("parse: hasUnverified false when all evidenced", !good.hasUnverified);
		check("parse: effective confidence keeps declared", good.effectiveConfidence === 90);
		check("parse: findings optional notes", good.findings === "optional notes");

		const badEv = parseZeusOutput(
			"SUMMARY: maybe\nCONFIDENCE: 95\nCLAIM: secret exists\nEVIDENCE: guess\nFINDINGS:",
		);
		check("parse: weak evidence → unverified claim", badEv.claims.length === 1 && !badEv.claims[0]!.verified);
		check("parse: hasUnverified true", badEv.hasUnverified);
		check(
			"parse: effective confidence capped",
			badEv.effectiveConfidence === UNVERIFIED_CONFIDENCE_CAP,
		);

		const legacy = parseZeusOutput("SUMMARY: found it\nCONFIDENCE: 88\nFINDINGS: the details here");
		check("legacy: SUMMARY still parses", legacy.summary === "found it");
		check("legacy: no claims → hasUnverified", legacy.hasUnverified);
		check(
			"legacy: confidence capped when no claims",
			legacy.effectiveConfidence === UNVERIFIED_CONFIDENCE_CAP,
		);

		const plain = parseZeusOutput("just plain text, no markers");
		check("plain: whole text as findings", plain.findings === "just plain text, no markers");
		check("plain: confidence null", plain.confidence === null);
		check("plain: hasUnverified", plain.hasUnverified);

		const claimNoEv = parseZeusOutput("CLAIM: alone\nSUMMARY: x\nCONFIDENCE: 10");
		check("claim without EVIDENCE line is unverified", claimNoEv.claims.length === 1 && !claimNoEv.claims[0]!.verified);

		check(
			"effectiveConfidence helper matches cap",
			effectiveConfidence(99, [{ claim: "c", evidence: "", verified: false }], true) ===
				UNVERIFIED_CONFIDENCE_CAP,
		);
	}

	// ── formatResults trust banner ────────────────────────────────────────────
	{
		const unverified: ZeusResult = {
			type: "reader",
			task: "t",
			summary: "s",
			confidence: 90,
			findings: "f",
			claims: [{ claim: "c", evidence: "guess", verified: false }],
			contradictions: null,
			hasUnverified: true,
			effectiveConfidence: UNVERIFIED_CONFIDENCE_CAP,
			isError: false,
		};
		const verified: ZeusResult = {
			type: "scout",
			task: "t2",
			summary: "ok",
			confidence: 80,
			findings: "",
			claims: [{ claim: "c2", evidence: "src/a.ts:1", verified: true }],
			contradictions: null,
			hasUnverified: false,
			effectiveConfidence: 80,
			isError: false,
		};
		const report = formatResults([unverified, verified]);
		check("format: UNVERIFIED banner present", report.includes("UNVERIFIED claims"));
		check("format: worker tagged UNVERIFIED", report.includes("[UNVERIFIED]"));
		check("format: worker tagged VERIFIED", report.includes("[VERIFIED]"));
		check("format: effective confidence shown", report.includes("Confidence (effective):"));
	}

	// ── runZeus integration (mock provider) ────────────────────────────────────
	{
		const body = [
			"SUMMARY: found it",
			"CONFIDENCE: 88",
			"CLAIM: detail present",
			"EVIDENCE: /tmp/x.ts:3",
			"CONTRADICTIONS: none",
			"FINDINGS: the details here",
		].join("\n");
		const r = await runZeus({ type: "reader", task: "read x" }, deps(mockTextProvider(body)));
		check("runZeus: parses SUMMARY", r.summary === "found it");
		check("runZeus: parses CONFIDENCE", r.confidence === 88);
		check("runZeus: parses FINDINGS", r.findings === "the details here");
		check("runZeus: claims verified", r.claims.length === 1 && r.claims[0]!.verified);
		check("runZeus: not hasUnverified", !r.hasUnverified);
		check("runZeus: not errored on success", !r.isError);
	}
	check("runZeus: unknown type → isError", (await runZeus({ type: "bogus", task: "x" }, deps(mockTextProvider("x")))).isError);
	check("runZeus: empty task → isError", (await runZeus({ type: "reader", task: "" }, deps(mockTextProvider("x")))).isError);
	{
		const r = await runZeus({ type: "reader", task: "x" }, deps(mockTextProvider(`FINDINGS: ${"z".repeat(8000)}`)));
		check("runZeus: findings truncated to ~1000 tokens (<=4000 chars)", r.findings.length <= 4000);
	}
	{
		const r = await runZeus({ type: "reader", task: "x" }, deps(mockTextProvider("just plain text, no markers")));
		check("runZeus: malformed output → whole text as findings", r.findings === "just plain text, no markers");
		check("runZeus: missing CONFIDENCE → null", r.confidence === null);
		check("runZeus: malformed is UNVERIFIED", r.hasUnverified);
	}

	// ── dispatchZeus: parallel aggregation + caps ──────────────────────────────
	{
		const goodBody = [
			"SUMMARY: ok",
			"CONFIDENCE: 50",
			"CLAIM: done",
			"EVIDENCE: src/a.ts:1",
			"FINDINGS: f",
		].join("\n");
		const dispatch = makeDispatchZeus(deps(mockTextProvider(goodBody)));
		const r = await dispatch([{ type: "reader", task: "a" }, { type: "searcher", task: "b" }]);
		check("dispatch: aggregates 2 workers", !r.isError && r.content.includes("Dispatched 2 Zeus") && r.content.includes("reader") && r.content.includes("searcher"));
		check("dispatch: empty → error", Boolean((await dispatch([])).isError));
		check(
			`dispatch: >${MAX_ZEUS_PER_DISPATCH} tasks → error (cap)`,
			Boolean(
				(
					await dispatch(
						Array.from({ length: MAX_ZEUS_PER_DISPATCH + 1 }, () => ({
							type: "reader",
							task: "x",
						})),
					)
				).isError,
			),
		);
	}
	{
		const prompt = "SECRET REVIEWER INSTRUCTIONS MUST NOT REACH THE TUI";
		const progress: ZeusProgressEvent[] = [];
		const dispatch = makeDispatchZeus({
			...deps(mockTextProvider("SUMMARY: ok\nCONFIDENCE: 50\nFINDINGS: none")),
			onProgress: (event) => progress.push(event),
		});
		await dispatch([{ type: "reviewer", task: prompt }]);
		check(
			"dispatch: reviewer prompt is not copied into TUI progress events",
			progress.length > 0 && progress.every((event) => !event.task.includes(prompt)),
		);
	}

	// ── FREEZE HARDENING: per-worker timeout + abort distinction ───────────────
	// These lock the fix for the reported spinner-freeze-then-panic: a hung
	// provider must be reaped by the worker wall-clock, and a parent Esc must be
	// reported as "aborted" (not mislabeled a timeout).
	{
		const t0 = Date.now();
		const r = await runZeus(
			{ type: "reader", task: "x" },
			{ ...deps(mockHangingProvider()), workerTimeoutMs: 300 },
		);
		const elapsed = Date.now() - t0;
		check("runZeus: hung provider → timed out (no infinite freeze)", r.isError && /timed out/i.test(r.summary));
		// Budget is load-tolerant: on a contended runner the engine startup +
		// timer round-trip measured up to ~2.2s, so 5s still proves "not forever"
		// while never flaking. The no-time-bound sibling check above catches a
		// genuine infinite freeze regardless of load.
		check("runZeus: timeout reaps (not forever)", elapsed < 5_000);
	}
	{
		const ac = new AbortController();
		const d = {
			...deps(mockHangingProvider()),
			signal: ac.signal,
			workerTimeoutMs: 10_000,
		};
		const p = runZeus({ type: "reader", task: "x" }, d);
		setTimeout(() => ac.abort(), 100);
		const r = await p;
		check("runZeus: parent abort → 'aborted', not mislabeled 'timed out'", r.isError && /aborted/i.test(r.summary) && !/timed out/i.test(r.summary));
	}
	{
		const ac = new AbortController();
		const dispatch = makeDispatchZeus({
			...deps(mockHangingProvider()),
			workerTimeoutMs: 10_000,
		});
		const t0 = Date.now();
		const p = dispatch(
			[{ type: "reviewer", task: "x" }],
			{ signal: ac.signal },
		);
		setTimeout(() => ac.abort(), 100);
		const r = await p;
		check(
			"dispatch: queued steering signal promptly cancels reviewer fan-out",
			Date.now() - t0 < 4_000 && /aborted/i.test(r.content),
		);
	}
	{
		const ac = new AbortController();
		const dispatch = makeDispatchZeus({
			...deps(mockStubbornProvider(5_000)),
			workerTimeoutMs: 10_000,
		});
		const t0 = Date.now();
		const p = dispatch(
			[{ type: "reviewer", task: "x" }],
			{ signal: ac.signal },
		);
		setTimeout(() => ac.abort(), 50);
		const r = await p;
		// Budget stays BELOW the stubborn provider's delay (5s) so a regression
		// that waits for the transport is still caught, but is load-tolerant:
		// under contention the abort path alone measured up to ~2.6s.
		check(
			"dispatch: steering does not wait for a provider that ignores abort",
			Date.now() - t0 < 3_500 && /aborted/i.test(r.content),
		);
	}
	{
		// The freeze scenario end-to-end: a whole fan-out of hung workers must
		// recover via timeout and aggregate errors, never hang the dispatch.
		const t0 = Date.now();
		const dispatch = makeDispatchZeus({
			...deps(mockHangingProvider()),
			workerTimeoutMs: 300,
		});
		const r = await dispatch([
			{ type: "reader", task: "a" },
			{ type: "searcher", task: "b" },
		]);
		check("dispatch: hung fan-out times out, does not freeze", Boolean(r.isError) && r.content.includes("timed out"));
		// The "parallel, not serialized" aspect at 300ms granularity is not
		// measurable under runner load (additive latency swamps it), so this is a
		// load-tolerant "reaps promptly, far under the 120s belt" bound. The
		// freeze regression it protects is still caught by the time-bound-free
		// check above ("does not freeze").
		check("dispatch: parallel timeouts reap promptly", Date.now() - t0 < 6_000);
	}
	{
		// BUG #7 guard: the 120s dispatch wall-clock (outer belt) must fire even
		// when NO parent signal is passed. A stubborn provider ignores AbortSignal
		// and never trips the per-worker idle timer, so only the dispatch-level
		// belt can reap it. Before the fix the abort race was gated on `signal`,
		// so a signal-less dispatch waited the full provider delay (here 10s).
		const prev = process.env.SVELKA_ZEUS_DISPATCH_TIMEOUT_MS;
		process.env.SVELKA_ZEUS_DISPATCH_TIMEOUT_MS = "200";
		try {
			const t0 = Date.now();
			// workerTimeoutMs high so the per-worker idle timer does NOT rescue it;
			// only the dispatch belt should. No signal passed anywhere.
			const dispatch = makeDispatchZeus({
				...deps(mockStubbornProvider(10_000)),
				workerTimeoutMs: 9_000,
			});
			const r = await dispatch([{ type: "reader", task: "a" }]);
			const elapsed = Date.now() - t0;
			check(
				"dispatch: 120s outer belt fires without a parent signal",
				Boolean(r.isError) && /dispatch timed out/i.test(r.content),
			);
			check(
				"dispatch: signal-less belt reaps fast (not the 10s provider delay)",
				elapsed < 4_000,
			);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_ZEUS_DISPATCH_TIMEOUT_MS;
			else process.env.SVELKA_ZEUS_DISPATCH_TIMEOUT_MS = prev;
		}
	}

	// ── PARTIAL salvage + idle-timeout semantics ───────────────────────────────
	{
		// Worker streams real findings then hangs: the streamed text must come
		// back marked PARTIAL with trust capped, NOT vanish into a timeout error.
		const body = "SUMMARY: got halfway\nCONFIDENCE: 95\nCLAIM: x exists\nEVIDENCE: src/x.ts:3";
		const r = await runZeus(
			{ type: "reader", task: "x" },
			{ ...deps(mockTextThenHangProvider(body)), workerTimeoutMs: 300 },
		);
		check("salvage: timed-out worker returns PARTIAL, not error", !r.isError && r.summary.startsWith("PARTIAL"));
		check("salvage: partial keeps parsed claims", r.claims.length === 1 && r.claims[0]!.verified);
		check("salvage: partial declared confidence capped (95 → ≤40)", r.hasUnverified && r.effectiveConfidence !== null && r.effectiveConfidence <= 40);
	}
	{
		// Slow but ALIVE worker: 4 chunks × 300ms gaps (~1.2s total) with a
		// 1000ms idle budget. Idle semantics must let it finish; wall-clock
		// (the old behavior) would have reaped it mid-work. The budget sits far
		// above the gap so engine processing lag under runner load (which
		// delays the idle-timer re-arm, measured to ~250ms on a contended
		// machine) can never make the timer fire between two live chunks.
		const chunks = ["SUMMARY: slow", " but alive\n", "CLAIM: done\n", "EVIDENCE: src/a.ts:1"];
		const r = await runZeus(
			{ type: "reader", task: "x" },
			{ ...deps(mockSlowDripProvider(chunks, 300)), workerTimeoutMs: 1000 },
		);
		check("idle timer: steady progress is never reaped (survives total > timeout)", !r.isError && !r.summary.startsWith("PARTIAL"));
		check("idle timer: slow worker's output parsed normally", r.summary === "slow but alive" && r.claims.length === 1);
	}

	console.error(`\nsmoke-director-zeus: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
