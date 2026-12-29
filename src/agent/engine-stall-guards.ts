// Pre-tool & post-tool stall guards, BashOutput poll deduplication,
// single-call batching nudges, causal/semantic progress checkpoints, malformed
// tool-call fail-closed gate wrapper, and adaptive turn extension extracted
// from src/agent/engine.ts.

import type { ToolCall } from "../types/core.ts";
import {
	nextPolicy,
	strategySwitchInstruction,
	type AdaptivePolicy,
	type ExecutionPolicy,
} from "./adaptive-policy.ts";
import { createCausalMemory, observeCausalTransition } from "./causal-memory.ts";
import {
	detectToolLoopCycle,
	DOOM_LOOP_THRESHOLD,
	EMPTY_POLL_STEER_THRESHOLD,
	EMPTY_POLL_STOP_THRESHOLD,
} from "./doom-loop.ts";
import type { RunAgentOptions } from "./engine.ts";
import { observeProgress, type ProgressState, updateSemanticStall } from "./semantic-progress.ts";
import type { ToolResult } from "./tool-execution.ts";
import type { TurnGuardState } from "./turn-guard.ts";

export interface EngineStallTracker {
	semanticProgressHistory: ProgressState[];
	causalMemory: ReturnType<typeof createCausalMemory>;
	causalCycleWarned: boolean;
	causalCycleCount: number;
	readonly causalCycleStopThreshold: number;
	semanticStallThreshold: number;
	semanticStallWarned: boolean;
	semanticStallCount: number;
	readonly semanticStallStopThreshold: number;
	activeExecutionPolicy: ExecutionPolicy | undefined;
	silentToolStreak: number;
	silentToolWarned: boolean;
	silentToolSteersUsed: number;
	readonly silentToolSteerCap: number;
	singleCallStreak: number;
	singleCallSteered: boolean;
	singleCallSteersUsed: number;
	readonly singleCallStreakLimit: number;
	readonly singleCallSteerCap: number;
	lastBashPollSignature: string;
	unchangedBashPollStreak: number;
	bashPollSteered: boolean;
	redundantBashPollSkips: number;
	distinctIntentsSinceDoomWarn: Set<string>;
	inspectionStreak: number;
	inspectionWarned: boolean;
	readonly inspectionWarnThreshold: number;
	readonly inspectionStopThreshold: number;
	readonly inspectionHardStopConfigured: boolean;
}

export function createEngineStallTracker(
	executionPolicy?: AdaptivePolicy,
): EngineStallTracker {
	const inspectionWarnThreshold = Math.max(
		3,
		Number(process.env.SVELKA_INSPECTION_WARN_THRESHOLD) || 24,
	);
	const rawInspectionStop = Number(process.env.SVELKA_INSPECTION_STOP_THRESHOLD);
	const inspectionHardStopConfigured = Number.isFinite(rawInspectionStop) && rawInspectionStop > 0;
	const inspectionStopThreshold = inspectionHardStopConfigured
		? Math.max(inspectionWarnThreshold + 2, rawInspectionStop)
		: Number.POSITIVE_INFINITY;
	return {
		semanticProgressHistory: [],
		causalMemory: createCausalMemory(),
		causalCycleWarned: false,
		causalCycleCount: 0,
		causalCycleStopThreshold: Math.max(2, Number(process.env.SVELKA_CAUSAL_CYCLE_STOP_THRESHOLD) || 20),
		semanticStallThreshold: Math.max(2, Number(process.env.SVELKA_SEMANTIC_STALL_THRESHOLD) || 2),
		semanticStallWarned: false,
		semanticStallCount: 0,
		semanticStallStopThreshold: Math.max(2, Number(process.env.SVELKA_SEMANTIC_STALL_STOP_THRESHOLD) || 5),
		activeExecutionPolicy: executionPolicy?.initial,
		silentToolStreak: 0,
		silentToolWarned: false,
		silentToolSteersUsed: 0,
		silentToolSteerCap: Math.max(1, Number(process.env.SVELKA_SILENT_TOOL_STEER_CAP) || 1),
		singleCallStreak: 0,
		singleCallSteered: false,
		singleCallSteersUsed: 0,
		singleCallStreakLimit: Number(process.env.SVELKA_SINGLE_CALL_STREAK_LIMIT) || 3,
		singleCallSteerCap: Number(process.env.SVELKA_SINGLE_CALL_STEER_CAP) || 2,
		lastBashPollSignature: "",
		unchangedBashPollStreak: 0,
		bashPollSteered: false,
		redundantBashPollSkips: 0,
		distinctIntentsSinceDoomWarn: new Set(),
		inspectionStreak: 0,
		inspectionWarned: false,
		inspectionWarnThreshold,
		inspectionStopThreshold,
		inspectionHardStopConfigured,
	};
}

const INSPECTION_TOOL_NAMES = new Set([
	"Read",
	"Grep",
	"Glob",
	"LS",
	"ToolSearch",
	"WebFetch",
	"WebSearch",
	"NotebookRead",
	"ListMcpResources",
	"ReadMcpResource",
]);

const BASH_MUTATION_CMD_RE =
	/\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|tee|install|patch|dd|truncate|make)\b|\b(?:sed|perl)\s+-[a-zA-Z]*i\b|\bgit\s+(?:add|commit|push|pull|merge|rebase|cherry-pick|checkout|switch|reset|revert|clean|rm|mv|apply|am|stash\s+(?:push|save|pop|apply|drop|clear)|tag\s+-)\b|\b(?:npm|bun|pnpm|yarn)\s+(?:install|add|remove|uninstall|update|upgrade|run\s+(?:deploy|build))\b|\bpip3?\s+(?:install|uninstall)\b|\b(?:go|cargo)\s+build\b/;

const BASH_PYTHON_MUTATION_RE =
	/\b(?:open\([^)]*['"][wa]|write_text|write_bytes|os\.remove|os\.unlink|shutil\.(?:copy|move|rmtree)|\.write_)\b/;

const BASH_INSPECTION_CMD_RE =
	/\b(?:grep|rg|egrep|fgrep|sed|awk|cat|head|tail|ls|find|fd|wc|diff|stat|file|which|pwd|tree|pytest)\b|\bgit\s+(?:status|diff|log|show|branch|stash\s+list|rev-parse|describe|ls-files)\b|\bpython3?\s+(?:-m\s+(?:unittest|pytest|py_compile)|-c|-\s*<<)|\b(?:bun|go)\s+test\b|\bnode\s+-e\b/;

export function isInspectionBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	const firstLine = trimmed.split("\n", 1)[0] ?? trimmed;
	const strippedRedirs = firstLine
		.replace(/\b[12]&?>&[12]\b/g, "")
		.replace(/&?>{1,2}\s*\/dev\/null\b/g, "")
		.replace(/\b[12]>>?\s*\/dev\/null\b/g, "");
	if (/(?:^|[\s\d&])>{1,2}\s*[^&\s]/.test(strippedRedirs)) return false;
	if (BASH_MUTATION_CMD_RE.test(firstLine)) return false;
	if (BASH_PYTHON_MUTATION_RE.test(trimmed)) return false;
	return BASH_INSPECTION_CMD_RE.test(firstLine);
}

export function isInspectionToolCall(call: ToolCall): boolean {
	if (INSPECTION_TOOL_NAMES.has(call.name)) return true;
	if (call.name === "Bash") {
		const cmd = typeof call.input?.command === "string" ? call.input.command : "";
		return isInspectionBashCommand(cmd);
	}
	return false;
}

export function isNonBlockingBashPollCall(call: ToolCall): boolean {
	return (
		call.name === "BashOutput" &&
		!(
			typeof call.input?.wait_seconds === "number" &&
			Number.isFinite(call.input.wait_seconds) &&
			call.input.wait_seconds > 0
		)
	);
}

export function resetBashPollTracking(tracker: EngineStallTracker): void {
	tracker.lastBashPollSignature = "";
	tracker.unchangedBashPollStreak = 0;
	tracker.bashPollSteered = false;
	tracker.redundantBashPollSkips = 0;
}

export function evaluatePreToolGuards(deps: {
	tracker: EngineStallTracker;
	guard: TurnGuardState;
	pendingCalls: ToolCall[];
	effectiveCalls: ToolCall[];
	allNoop: boolean;
	turnSignature: string;
	pollingOnly: boolean;
	allNonBlockingBashPolls: boolean;
	assistantText: string;
	effectiveSilentThreshold: number;
	doomThreshold?: number;
	doomLoopPolicy?: "stop" | "recover";
	trySteer: (text: string) => boolean;
}): { skipToolReason: string | undefined; stopAfterTools: boolean } {
	const {
		tracker,
		guard,
		pendingCalls,
		effectiveCalls,
		allNoop,
		turnSignature,
		pollingOnly,
		allNonBlockingBashPolls,
		assistantText,
		effectiveSilentThreshold,
		doomThreshold,
		doomLoopPolicy,
		trySteer,
	} = deps;
	const activeDoomThreshold = doomThreshold ?? DOOM_LOOP_THRESHOLD;
	const historyCap = Math.max(16, activeDoomThreshold * 4);
	let skipToolReason: string | undefined;
	let stopAfterTools = false;
	let cycle: ReturnType<typeof detectToolLoopCycle> = null;

	if (pollingOnly) {
		guard.identicalTurnStreak = 0;
		guard.lastTurnSignature = "";
		guard.recentTurnSignatures = [];
		if (allNonBlockingBashPolls) {
			const sameProcesses = pendingCalls.map(call => String(call.input?.bash_id ?? "").trim()).sort();
			const previousProcesses = tracker.lastBashPollSignature.split("|").map(part => part.split("@")[0]);
			if (tracker.unchangedBashPollStreak >= 4 && sameProcesses.length === previousProcesses.length &&
				sameProcesses.every((id, i) => id === previousProcesses[i])) {
				skipToolReason =
					"Skipped redundant non-blocking BashOutput poll (process is still running with unchanged output). End your turn so the TUI notifies you on completion, do independent work, or call BashOutput once with wait_seconds=30.";
				tracker.redundantBashPollSkips += 1;
				if (tracker.redundantBashPollSkips >= 2) stopAfterTools = true;
			}
		} else {
			tracker.redundantBashPollSkips = 0;
		}
	} else {
		guard.lastPollSignature = "";
		guard.lastPollResultFingerprint = "";
		guard.identicalPollStreak = 0;
		guard.pollWarned = false;
		if (turnSignature === guard.lastTurnSignature) guard.identicalTurnStreak += 1;
		else {
			guard.lastTurnSignature = turnSignature;
			guard.identicalTurnStreak = 1;
		}
		guard.recentTurnSignatures.push(turnSignature);
		if (guard.recentTurnSignatures.length > historyCap) {
			guard.recentTurnSignatures.splice(0, guard.recentTurnSignatures.length - historyCap);
		}
		cycle = detectToolLoopCycle(guard.recentTurnSignatures, activeDoomThreshold);
	}

	if (!pollingOnly && guard.identicalTurnStreak >= activeDoomThreshold) {
		if (!guard.doomWarned) {
			guard.doomWarned = true;
			tracker.distinctIntentsSinceDoomWarn.clear();
			const callNames = (allNoop ? pendingCalls : effectiveCalls).map((c) => c.name).join(", ");
			const injected = trySteer(
				allNoop
					? "[system] Those commands do nothing. Call a DIFFERENT, real tool or give your answer in content. Do not emit more no-op commands."
					: `[system] Same tool call(s) (${callNames}) repeated. Act on the result you have or call a DIFFERENT tool.`,
			);
			skipToolReason = allNoop
				? "Skipped no-op commands; they do nothing. Call a real tool or answer."
				: doomLoopPolicy === "recover"
					? "Repeated tool call skipped; act on the preceding result or change approach."
					: "Repeated tool call skipped by the doom-loop guard; use the preceding result.";
			if (!injected) stopAfterTools = true;
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
			guard.recentTurnSignatures = [];
		} else {
			const callNames = pendingCalls.map((c) => c.name).join(", ");
			skipToolReason = allNoop
				? "doom loop detected: repeated no-op commands"
				: doomLoopPolicy === "recover"
					? `Repeated tool call (${callNames}) paused; answer from existing evidence.`
					: `doom loop detected: repeated tool call(s) (${callNames})`;
			stopAfterTools = true;
		}
	} else if (cycle && cycle.period >= 2) {
		const callNames = guard.recentTurnSignatures
			.slice(-cycle.period)
			.map((signature) => signature.split(":")[0])
			.join(" -> ");
		if (!guard.doomWarned) {
			guard.doomWarned = true;
			tracker.distinctIntentsSinceDoomWarn.clear();
			const injected = trySteer(
				`[system] Repeating ${cycle.period}-turn tool cycle (${callNames}) detected with identical arguments. Break the cycle: change your approach, edit/act on existing evidence, or finish with your findings.`,
			);
			skipToolReason = doomLoopPolicy === "recover"
				? "Repeating tool cycle skipped; change approach instead of repeating the same cycle."
				: "Oscillating tool call cycle skipped by the doom-loop guard; change approach instead of repeating the same cycle.";
			if (!injected) stopAfterTools = true;
			guard.recentTurnSignatures = [];
			guard.identicalTurnStreak = 0;
			guard.lastTurnSignature = "";
		} else {
			skipToolReason = doomLoopPolicy === "recover"
				? `Repeating ${cycle.period}-turn cycle (${callNames}) paused; answer from existing evidence.`
				: `doom loop detected: oscillating tool call cycle (${cycle.period}-turn: ${callNames})`;
			stopAfterTools = true;
		}
	}

	if (effectiveSilentThreshold > 0 && assistantText.trim() === "") {
		tracker.silentToolStreak += 1;
		if (
			tracker.silentToolStreak >= effectiveSilentThreshold &&
			tracker.silentToolSteersUsed < tracker.silentToolSteerCap
		) {
			tracker.silentToolWarned = true;
			tracker.silentToolSteersUsed += 1;
			tracker.silentToolStreak = 0;
			trySteer(
				"[system] State progress in ONE short sentence (max ~120 chars), then immediately continue with the next tool/action. Do not explain reasoning.",
			);
		}
	} else {
		tracker.silentToolStreak = 0;
	}

	return { skipToolReason, stopAfterTools };
}

export function evaluatePostToolGuards(deps: {
	tracker: EngineStallTracker;
	guard: TurnGuardState;
	turn: number;
	pendingCalls: ToolCall[];
	turnResults: ToolResult[];
	turnSignature: string;
	pollingOnly: boolean;
	allNonBlockingBashPolls: boolean;
	skipToolReason: string | undefined;
	stopAfterTools: boolean;
	doomLoopPolicy?: "stop" | "recover";
	executionPolicy?: AdaptivePolicy;
	trySteer: (text: string) => boolean;
}): { skipToolReason: string | undefined; stopAfterTools: boolean } {
	const {
		tracker,
		guard,
		turn,
		pendingCalls,
		turnResults,
		turnSignature,
		pollingOnly,
		allNonBlockingBashPolls,
		executionPolicy,
		trySteer,
	} = deps;
	let { skipToolReason, stopAfterTools } = deps;

	if (pollingOnly) {
		const resultFingerprint = turnResults
			.map((r) => `${r.isError ? "E" : "O"}:${r.content.trim()}`)
			.join("|");
		if (
			turnSignature === guard.lastPollSignature &&
			resultFingerprint === guard.lastPollResultFingerprint
		) {
			guard.identicalPollStreak += 1;
		} else {
			guard.identicalPollStreak = 1;
			guard.pollWarned = false;
			guard.lastPollSignature = turnSignature;
			guard.lastPollResultFingerprint = resultFingerprint;
		}
		if (guard.identicalPollStreak === EMPTY_POLL_STEER_THRESHOLD && !guard.pollWarned) {
			guard.pollWarned = true;
			trySteer(
				"[system] Repeated BashOutput polls returned identical unchanged output. Do not keep rapid-polling: inspect/stop the stalled background process or report current status.",
			);
		}
		if (guard.identicalPollStreak >= EMPTY_POLL_STOP_THRESHOLD) {
			skipToolReason = `doom loop detected: stalled BashOutput polling returned identical output ${guard.identicalPollStreak} times`;
			stopAfterTools = true;
		}
	}

	if (pollingOnly && !skipToolReason) {
		const allUnchangedRunning = pendingCalls.every((call, idx) => {
			if (call.name !== "BashOutput") return false;
			const content = turnResults[idx]?.content ?? "";
			// Without `since`, the same stdout can be replayed on every poll.
			return /^Status:\s*running\b/im.test(content) &&
				(/^cursor:\s*\d+:\d+\s*$/im.test(content) || !/^--- std(?:out|err)\b/m.test(content));
		});
		if (allUnchangedRunning) {
			const sig = pendingCalls
				.map((call, idx) => {
					const id = String(call.input?.bash_id ?? "").trim();
					const cursor = turnResults[idx]?.content.match(/^cursor:\s*(\S+)/im)?.[1] ?? "";
					const progressKey = cursor || (turnResults[idx]?.content ?? "");
					return `${id}@${progressKey}`;
				})
				.sort()
				.join("|");
			if (sig === tracker.lastBashPollSignature) {
				tracker.unchangedBashPollStreak += 1;
			} else {
				tracker.lastBashPollSignature = sig;
				tracker.unchangedBashPollStreak = 1;
				tracker.bashPollSteered = false;
				tracker.redundantBashPollSkips = 0;
			}
			if (
				tracker.unchangedBashPollStreak === 2 &&
				!tracker.bashPollSteered &&
				allNonBlockingBashPolls
			) {
				tracker.bashPollSteered = true;
				trySteer(
					"[system] Background process is still running with no new output. Stop polling BashOutput in a tight loop: either call BashOutput ONCE with wait_seconds=30, do other independent work, or end your turn and let the TUI wake you automatically when it finishes.",
				);
			}
		} else {
			resetBashPollTracking(tracker);
		}
	} else if (!pollingOnly) {
		resetBashPollTracking(tracker);
	}

	if (pendingCalls.length === 1 && !pollingOnly) tracker.singleCallStreak += 1;
	else if (pendingCalls.length > 1) {
		tracker.singleCallStreak = 0;
		tracker.singleCallSteered = false;
	}
	if (
		tracker.singleCallStreak >= tracker.singleCallStreakLimit &&
		!tracker.singleCallSteered &&
		tracker.singleCallSteersUsed < tracker.singleCallSteerCap
	) {
		if (
			trySteer(
				`[system] Batching checkpoint: the last ${tracker.singleCallStreak} turns each made one tool call. Every turn re-sends the whole transcript, so single-call turns are what makes a long task expensive. If the next step needs several independent reads, searches or commands, emit them together in ONE turn; run them sequentially only when one result decides the next call.`,
			)
		) {
			tracker.singleCallSteered = true;
			tracker.singleCallSteersUsed += 1;
		}
	}

	const progressState = observeProgress(turn, pendingCalls, turnResults);
	const semanticStall = updateSemanticStall(
		tracker.semanticProgressHistory,
		progressState,
		tracker.semanticStallThreshold,
	);
	tracker.semanticProgressHistory.push(progressState);
	if (tracker.semanticProgressHistory.length > 8) tracker.semanticProgressHistory.shift();

	const causalSignal = observeCausalTransition(tracker.causalMemory, progressState);
	if (!pollingOnly && causalSignal.cycle) {
		tracker.causalCycleCount += 1;
		if (!tracker.causalCycleWarned) {
			tracker.causalCycleWarned = true;
			trySteer(
				"[system] Causal execution checkpoint: the investigation has returned to a previously traversed state through a different path. Treat this as an execution-cycle signal, not fresh evidence. Break the cycle deliberately: choose an unvisited artifact, test a competing hypothesis, or change the tool strategy before repeating any prior branch.",
			);
		} else if (tracker.causalCycleCount >= tracker.causalCycleStopThreshold) {
			skipToolReason ??= `doom loop detected: repeated causal execution cycle (${tracker.causalCycleCount} cycles without new evidence)`;
			stopAfterTools = true;
		}
	}

	if (!pollingOnly && semanticStall.stalled) {
		tracker.semanticStallCount += 1;
		if (!tracker.semanticStallWarned) {
			tracker.semanticStallWarned = true;
			if (executionPolicy) {
				const next = nextPolicy(
					executionPolicy,
					tracker.activeExecutionPolicy ?? executionPolicy.initial,
				);
				if (next) tracker.activeExecutionPolicy = next;
			}
			const strategyAction = tracker.activeExecutionPolicy
				? ` Apply this concrete strategy now: ${strategySwitchInstruction(tracker.activeExecutionPolicy)}`
				: " Choose a materially different strategy and explain which new evidence it should produce.";
			trySteer(
				`[system] Semantic progress checkpoint: the last execution turns produced the same intent and evidence. This is a stall signal, not proof the task is impossible. Do not repeat the prior path.${tracker.activeExecutionPolicy ? ` The active execution strategy is now ${tracker.activeExecutionPolicy}.` : ""}${strategyAction} Current repository state and fresh verification outrank historical policy. Do not claim progress until new evidence is observed.`,
			);
		} else if (tracker.semanticStallCount >= tracker.semanticStallStopThreshold) {
			skipToolReason ??= `doom loop detected: repeated semantic stall (${tracker.semanticStallCount} checkpoints without new evidence)`;
			stopAfterTools = true;
		}
	}

	if (!pollingOnly && guard.doomWarned && !stopAfterTools && !skipToolReason && progressState.productive && !semanticStall.stalled && !causalSignal.cycle) {
		// Genuine recovery: if the agent moved on to >=5 distinct productive
		// intents without repeating/cycling (rules out period-1..4 loops), clear
		// doomWarned so an unrelated repeat 30 turns later still gets a steer first.
		tracker.distinctIntentsSinceDoomWarn.add(progressState.intentDigest);
		if (tracker.distinctIntentsSinceDoomWarn.size >= 5) {
			guard.doomWarned = false;
			tracker.distinctIntentsSinceDoomWarn.clear();
		}
	} else if (!guard.doomWarned && tracker.distinctIntentsSinceDoomWarn.size > 0) {
		tracker.distinctIntentsSinceDoomWarn.clear();
	}

	if (!pollingOnly && pendingCalls.length > 0 && !stopAfterTools && !skipToolReason) {
		if (pendingCalls.every((call) => isInspectionToolCall(call))) {
			tracker.inspectionStreak += 1;
			if (!tracker.inspectionWarned && tracker.inspectionStreak >= tracker.inspectionWarnThreshold) {
				tracker.inspectionWarned = true;
				trySteer(
					`[system] Exploration checkpoint: ${tracker.inspectionStreak} consecutive inspection turns with no edits or final answer. If you already have enough context, proceed with the concrete edit or final answer.`,
				);
			} else if (
				tracker.inspectionHardStopConfigured &&
				tracker.inspectionStreak >= tracker.inspectionStopThreshold
			) {
				skipToolReason ??= `Extended inspection loop paused (${tracker.inspectionStreak} consecutive read-only turns without edits); answer or propose the next concrete edit from existing evidence.`;
				stopAfterTools = true;
			}
		} else {
			tracker.inspectionStreak = 0;
			tracker.inspectionWarned = false;
		}
	}

	return { skipToolReason, stopAfterTools };
}

export function wrapMalformedToolGuard(opts: RunAgentOptions): RunAgentOptions {
	const malformedToolResult = (call: ToolCall): ToolResult => ({
		content:
			`Tool call arguments were invalid JSON, so the tool did not run (${call.argsError}). ` +
			`Re-issue ${call.name} with complete, well-formed JSON arguments.`,
		isError: true,
	});
	if (opts.toolRunner) {
		return {
			...opts,
			toolRunner: Object.assign(
				Object.create(Object.getPrototypeOf(opts.toolRunner)),
				opts.toolRunner,
				{
					gate: (call: ToolCall) =>
						call.argsError
							? Promise.resolve({ approved: false as const, result: malformedToolResult(call) })
							: opts.toolRunner!.gate(call),
				},
			),
		};
	}
	if (opts.executeTool) {
		return {
			...opts,
			executeTool: (call: ToolCall) =>
				call.argsError ? Promise.resolve(malformedToolResult(call)) : opts.executeTool!(call),
		};
	}
	return opts;
}

export function computeAdaptiveTurnExtension(deps: {
	isAdaptiveTurnsEnabled: boolean;
	turn: number;
	currentMaxTurns: number;
	adaptiveTurnsCap: number;
	guard: TurnGuardState;
	semanticProgressHistory: readonly ProgressState[];
}): number {
	const {
		isAdaptiveTurnsEnabled,
		turn,
		currentMaxTurns,
		adaptiveTurnsCap,
		guard,
		semanticProgressHistory,
	} = deps;
	if (
		!isAdaptiveTurnsEnabled ||
		turn !== currentMaxTurns - 1 ||
		currentMaxTurns >= adaptiveTurnsCap ||
		guard.completedToolCalls <= 0 ||
		semanticProgressHistory.length < 2
	) {
		return 0;
	}
	const latestState = semanticProgressHistory.at(-1);
	const priorState = semanticProgressHistory.at(-2);
	const isMakingProgress =
		latestState?.productive === true &&
		(latestState.evidenceDigest !== priorState?.evidenceDigest ||
			latestState.intentDigest !== priorState?.intentDigest);
	if (!isMakingProgress || guard.forceToolFreeNextAttempt) return 0;
	return Math.min(5, adaptiveTurnsCap - currentMaxTurns);
}
