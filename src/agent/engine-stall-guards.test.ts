import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolCall } from "../types/core.ts";
import type { RunAgentOptions } from "./engine.ts";
import {
	computeAdaptiveTurnExtension,
	createEngineStallTracker,
	evaluatePostToolGuards,
	evaluatePreToolGuards,
	isInspectionBashCommand,
	isInspectionToolCall,
	isNonBlockingBashPollCall,
	wrapMalformedToolGuard,
} from "./engine-stall-guards.ts";
import { createTurnGuardState } from "./turn-guard.ts";

describe("engine-stall-guards", () => {
	test("evaluatePreToolGuards and evaluatePostToolGuards track BashOutput poll streaks and batching checkpoints", () => {
		const tracker = createEngineStallTracker();
		const guard = createTurnGuardState(1024);
		const steered: string[] = [];
		const pollCall: ToolCall = { id: "b1", name: "BashOutput", input: { bash_id: "bg_0001" } };
		expect(isNonBlockingBashPollCall(pollCall)).toBe(true);
		expect(
			isNonBlockingBashPollCall({ id: "b2", name: "BashOutput", input: { bash_id: "bg_0001", wait_seconds: 10 } }),
		).toBe(false);

		const pollOutput = [{ content: "Status: running\ncursor: 0:0", isError: false }];
		for (let turn = 0; turn < 4; turn++) {
			evaluatePostToolGuards({
				tracker,
				guard,
				turn,
				pendingCalls: [pollCall],
				turnResults: pollOutput,
				turnSignature: "BashOutput:bg_0001",
				pollingOnly: true,
				allNonBlockingBashPolls: true,
				skipToolReason: undefined,
				stopAfterTools: false,
				trySteer: (t) => {
					steered.push(t);
					return true;
				},
			});
		}
		expect(steered.some((t) => t.includes("tight loop"))).toBe(true);

		const pre = evaluatePreToolGuards({
			tracker,
			guard,
			pendingCalls: [pollCall],
			effectiveCalls: [pollCall],
			allNoop: false,
			turnSignature: "BashOutput:bg_0001",
			pollingOnly: true,
			allNonBlockingBashPolls: true,
			assistantText: "checking",
			effectiveSilentThreshold: 0,
			trySteer: () => true,
		});
		expect(pre.skipToolReason).toContain("Skipped redundant non-blocking BashOutput poll");
	});

	test("wrapMalformedToolGuard blocks unparseable JSON arguments at both toolRunner.gate and executeTool", async () => {
		let executed = 0;
		const badCall: ToolCall = {
			id: "bad1",
			name: "Edit",
			input: {},
			argsError: "Unexpected end of JSON",
		};
		const goodCall: ToolCall = { id: "ok1", name: "Edit", input: { file_path: "a.ts" } };

		const baseOpts = {
			provider: {} as LLMProvider,
			systemPrompt: "sys",
			model: "gpt-5",
			maxTokens: 1024,
			tools: [],
			messages: [],
			executeTool: async () => {
				executed += 1;
				return { content: "ran" };
			},
		} as RunAgentOptions;

		const wrappedExec = wrapMalformedToolGuard(baseOpts);
		const badRes = await wrappedExec.executeTool(badCall);
		expect(badRes.isError).toBe(true);
		expect(badRes.content).toContain("Unexpected end of JSON");
		expect(executed).toBe(0);

		const goodRes = await wrappedExec.executeTool(goodCall);
		expect(goodRes.content).toBe("ran");
		expect(executed).toBe(1);
	});

	test("computeAdaptiveTurnExtension grants bounded extension only when productive progress occurs at final turn", () => {
		const guard = createTurnGuardState(1024);
		guard.completedToolCalls = 3;
		expect(
			computeAdaptiveTurnExtension({
				isAdaptiveTurnsEnabled: true,
				turn: 9,
				currentMaxTurns: 10,
				adaptiveTurnsCap: 20,
				guard,
				semanticProgressHistory: [
					{ turn: 8, evidenceDigest: "e1", intentDigest: "i1", productive: true },
					{ turn: 9, evidenceDigest: "e2", intentDigest: "i2", productive: true },
				],
			}),
		).toBe(5);

		guard.forceToolFreeNextAttempt = true;
		expect(
			computeAdaptiveTurnExtension({
				isAdaptiveTurnsEnabled: true,
				turn: 9,
				currentMaxTurns: 10,
				adaptiveTurnsCap: 20,
				guard,
				semanticProgressHistory: [
					{ turn: 8, evidenceDigest: "e1", intentDigest: "i1", productive: true },
					{ turn: 9, evidenceDigest: "e2", intentDigest: "i2", productive: true },
				],
			}),
		).toBe(0);
	});

	test("evaluatePostToolGuards escalates repeated semantic stalls and causal cycles to stopAfterTools", () => {
		const tracker = createEngineStallTracker();
		const guard = createTurnGuardState(1024);
		const steered: string[] = [];
		const readA: ToolCall = { id: "r1", name: "Read", input: { path: "a.ts" } };
		const readB: ToolCall = { id: "r2", name: "Read", input: { path: "b.ts" } };
		const results = [{ content: "same-content", isError: false }];

		// Alternates A -> B -> ... across causal cycles until stop threshold trips
		let lastDecision = { skipToolReason: undefined as string | undefined, stopAfterTools: false };
		for (let turn = 0; turn < 26; turn++) {
			const call = turn % 2 === 0 ? readA : readB;
			lastDecision = evaluatePostToolGuards({
				tracker,
				guard,
				turn,
				pendingCalls: [call],
				turnResults: results,
				turnSignature: `Read:${call.input.path}`,
				pollingOnly: false,
				allNonBlockingBashPolls: false,
				skipToolReason: undefined,
				stopAfterTools: false,
				trySteer: (t) => {
					steered.push(t);
					return true;
				},
			});
			if (lastDecision.stopAfterTools) break;
		}
		expect(steered.some((t) => t.includes("Causal execution checkpoint"))).toBe(true);
		expect(lastDecision.stopAfterTools).toBe(true);
		expect(lastDecision.skipToolReason).toContain("repeated causal execution cycle");
	});

	test("doomWarned resets after 5 distinct productive intents so unrelated later repeats steer first instead of dying", () => {
		const tracker = createEngineStallTracker();
		const guard = createTurnGuardState(1024);
		const steered: string[] = [];
		const repeatCall: ToolCall = { id: "b1", name: "Bash", input: { command: "pytest -q" } };

		// 1. First 3-turn repeat trips doomWarned + steer, does not stop.
		let pre = { skipToolReason: undefined as string | undefined, stopAfterTools: false };
		for (let i = 0; i < 3; i++) {
			pre = evaluatePreToolGuards({
				tracker, guard, pendingCalls: [repeatCall], effectiveCalls: [repeatCall],
				allNoop: false, turnSignature: "Bash:pytest -q", pollingOnly: false,
				allNonBlockingBashPolls: false, assistantText: "", effectiveSilentThreshold: 0,
				trySteer: (t) => { steered.push(t); return true; },
			});
		}
		expect(guard.doomWarned).toBe(true);
		expect(pre.stopAfterTools).toBe(false);

		// 2. Model recovers with 5 distinct productive tool calls.
		for (let i = 0; i < 5; i++) {
			const call: ToolCall = { id: `d${i}`, name: "Read", input: { path: `file-${i}.ts` } };
			const sig = `Read:file-${i}.ts`;
			const preDistinct = evaluatePreToolGuards({
				tracker, guard, pendingCalls: [call], effectiveCalls: [call],
				allNoop: false, turnSignature: sig, pollingOnly: false,
				allNonBlockingBashPolls: false, assistantText: "ok", effectiveSilentThreshold: 0,
				trySteer: () => true,
			});
			evaluatePostToolGuards({
				tracker, guard, turn: 10 + i, pendingCalls: [call],
				turnResults: [{ content: `content-${i}`, isError: false }],
				turnSignature: sig, pollingOnly: false, allNonBlockingBashPolls: false,
				skipToolReason: preDistinct.skipToolReason, stopAfterTools: preDistinct.stopAfterTools,
				trySteer: () => true,
			});
		}
		expect(guard.doomWarned).toBe(false);

		// 3. A later unrelated repeat gets a warning steer first instead of instant fatal stop.
		const laterCall: ToolCall = { id: "l1", name: "Bash", input: { command: "git status" } };
		for (let i = 0; i < 3; i++) {
			pre = evaluatePreToolGuards({
				tracker, guard, pendingCalls: [laterCall], effectiveCalls: [laterCall],
				allNoop: false, turnSignature: "Bash:git status", pollingOnly: false,
				allNonBlockingBashPolls: false, assistantText: "", effectiveSilentThreshold: 0,
				trySteer: (t) => { steered.push(t); return true; },
			});
		}
		expect(pre.stopAfterTools).toBe(false);
		expect(steered.length).toBe(2);
	});

	test("isInspectionBashCommand classifies read-only inspection commands vs mutating commands", () => {
		expect(isInspectionBashCommand("cd ~/artex-global && grep -n 'foo' a.py")).toBe(true);
		expect(isInspectionBashCommand("sed -n '50,70p' SKILL.md")).toBe(true);
		expect(isInspectionBashCommand("git diff --stat | cat")).toBe(true);
		expect(isInspectionBashCommand("git log --oneline -8")).toBe(true);
		expect(isInspectionBashCommand("python3 -m unittest test_artemix.py")).toBe(true);
		expect(isInspectionBashCommand("python3 - <<'PYEOF' 2>&1 | tail -24\nprint(1 -> 2)\nPYEOF")).toBe(true);

		expect(isInspectionBashCommand("sed -i '' 's/a/b/g' a.py")).toBe(false);
		expect(isInspectionBashCommand("echo hello > out.txt")).toBe(false);
		expect(isInspectionBashCommand("git commit -m 'fix'")).toBe(false);
		expect(isInspectionBashCommand("rm -rf /tmp/foo")).toBe(false);
		expect(isInspectionBashCommand("python3 - <<'PYEOF'\nopen('a.txt', 'w').write('x')\nPYEOF")).toBe(false);

		expect(isInspectionToolCall({ id: "1", name: "Read", input: { file_path: "a.ts" } })).toBe(true);
		expect(isInspectionToolCall({ id: "2", name: "Edit", input: { file_path: "a.ts" } })).toBe(false);
	});

	test("inspectionStreak counts once per turn, warns softly at 24 without stopping recover mode, resets on Edit, and only hard-stops if configured", () => {
		const tracker = createEngineStallTracker();
		const guard = createTurnGuardState(1024);
		const steered: string[] = [];

		// Running BOTH pre and post guards for 1 turn only increments inspectionStreak by 1 (never double-counted),
		// and even 30 distinct read-only turns in recover mode must NOT stop tools when no hard-stop env is set.
		for (let i = 0; i < 30; i++) {
			const call: ToolCall = {
				id: `b${i}`,
				name: "Bash",
				input: { command: `cd ~/repo && sed -n '${i * 10 + 1},${i * 10 + 10}p' file.py` },
			};
			const pre = evaluatePreToolGuards({
				tracker,
				guard,
				pendingCalls: [call],
				effectiveCalls: [call],
				allNoop: false,
				turnSignature: `Bash:sed-${i}`,
				pollingOnly: false,
				allNonBlockingBashPolls: false,
				assistantText: "checking",
				effectiveSilentThreshold: 0,
				doomLoopPolicy: "recover",
				trySteer: (t) => {
					steered.push(t);
					return true;
				},
			});
			expect(pre.stopAfterTools).toBe(false);
			const decision = evaluatePostToolGuards({
				tracker,
				guard,
				turn: i,
				pendingCalls: [call],
				turnResults: [{ content: `lines-${i}`, isError: false }],
				turnSignature: `Bash:sed-${i}`,
				pollingOnly: false,
				allNonBlockingBashPolls: false,
				skipToolReason: pre.skipToolReason,
				stopAfterTools: pre.stopAfterTools,
				doomLoopPolicy: "recover",
				trySteer: (t) => {
					steered.push(t);
					return true;
				},
			});
			expect(decision.stopAfterTools).toBe(false);
		}
		expect(tracker.inspectionStreak).toBe(30);
		expect(steered.some((t) => t.includes("Exploration checkpoint: 24 consecutive inspection turns"))).toBe(true);

		// Mutating tool resets the streak.
		evaluatePostToolGuards({
			tracker,
			guard,
			turn: 30,
			pendingCalls: [{ id: "e1", name: "Edit", input: { file_path: "file.py" } }],
			turnResults: [{ content: "updated", isError: false }],
			turnSignature: "Edit:file.py",
			pollingOnly: false,
			allNonBlockingBashPolls: false,
			skipToolReason: undefined,
			stopAfterTools: false,
			doomLoopPolicy: "recover",
			trySteer: (t) => {
				steered.push(t);
				return true;
			},
		});
		expect(tracker.inspectionStreak).toBe(0);
		expect(tracker.inspectionWarned).toBe(false);

		// Explicit SVELKA_INSPECTION_STOP_THRESHOLD opts back into hard pause if desired.
		const prevWarn = process.env.SVELKA_INSPECTION_WARN_THRESHOLD;
		const prevStop = process.env.SVELKA_INSPECTION_STOP_THRESHOLD;
		process.env.SVELKA_INSPECTION_WARN_THRESHOLD = "4";
		process.env.SVELKA_INSPECTION_STOP_THRESHOLD = "6";
		try {
			const explicitTracker = createEngineStallTracker();
			const explicitGuard = createTurnGuardState(1024);
			let lastDecision = { skipToolReason: undefined as string | undefined, stopAfterTools: false };
			for (let i = 0; i < 6; i++) {
				const call: ToolCall = {
					id: `r${i}`,
					name: "Bash",
					input: { command: `git log --oneline -${i + 1}` },
				};
				lastDecision = evaluatePostToolGuards({
					tracker: explicitTracker,
					guard: explicitGuard,
					turn: i,
					pendingCalls: [call],
					turnResults: [{ content: `commit-${i}`, isError: false }],
					turnSignature: `Bash:git-log-${i}`,
					pollingOnly: false,
					allNonBlockingBashPolls: false,
					skipToolReason: undefined,
					stopAfterTools: false,
					doomLoopPolicy: "recover",
					trySteer: () => true,
				});
			}
			expect(lastDecision.stopAfterTools).toBe(true);
			expect(lastDecision.skipToolReason).toContain("Extended inspection loop paused (6 consecutive read-only turns");
		} finally {
			if (prevWarn === undefined) delete process.env.SVELKA_INSPECTION_WARN_THRESHOLD;
			else process.env.SVELKA_INSPECTION_WARN_THRESHOLD = prevWarn;
			if (prevStop === undefined) delete process.env.SVELKA_INSPECTION_STOP_THRESHOLD;
			else process.env.SVELKA_INSPECTION_STOP_THRESHOLD = prevStop;
		}
	});
});
