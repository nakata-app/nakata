import { existsSync, readFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { ActStore } from "../act/index.ts";
import { compact, } from "../agent/compaction.ts";
import { runQuery } from "../agent/query.ts";
import {
	type ActiveGoal,
	buildGoalContinuePrompt,
	buildGoalJudgeMessage,
	formatGoalElapsed,
	formatGoalRecord,
	parseGoalVerdict,
} from "../commands/builtin/goal.ts";
import { parseLoopArgs } from "../commands/builtin/loop.ts";
import {
	type ActCompletionView,
	type ContinuationInputs,
	decideContinuation,
	resolveAutonomousCompletion,
} from "../continuation/controller.ts";
import { clearContinuation, saveContinuation } from "../continuation/persistence.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { clearHeartbeat, writeHeartbeat } from "../orchestration/watchdog-heartbeat.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
	appendMessage,
	readSession,
	readSessionWindow,
} from "../session/store.ts";
import { setActiveLoopSnapshot } from "../tasks/schedule-summary.ts";
import { clearWakeup, consumeWakeup } from "../tasks/wakeup-store.ts";
import {
	installWatchdogCron,
	removeWatchdogCron,
	watchdogPlistExists,
} from "./watchdog-cron.ts";

type LoopState = {
	prompt: string;
	intervalMs: number | null;
	checkpoint: boolean;
	phase: "main" | "notes" | "compacting";
	timer: ReturnType<typeof setInterval> | null;
	autonomous: boolean;
	iterations: number;
	startedAt: number;
	nextFireAt: number | null;
};

export interface LoopControllerDeps {
	runtime: {
		ctx: { cwd: string };
		signal: AbortSignal;
	};
	/** Shared mutable turn machinery owned by entry.ts. */
	turnState: TurnState;
	runTurnDeps: {
		sessionRef: { current: { id: string; path: string } };
		providerRef: { current: LLMProvider };
		modelRef: { current: string };
		systemPromptRef: { current: string };
		turnAcRef: { current: AbortController | null };
	};
	/** Whether a turn is running (read via accessor to share one source of truth). */
	isBusy: () => boolean;
	hasQueuedWork: () => boolean;
	setBusy: (value: boolean) => void;
	setTurnStartMs: (value: number) => void;
	submit: (text: string) => void;
	requestRender: () => void;
	drainQueued: () => boolean;
	installCompactedSession: (
		messages: Awaited<ReturnType<typeof compact>>,
		truncated: boolean,
		compactRow: { id: string; startedAt: number },
	) => void;
}

export interface LoopController {
	loopState: () => LoopState | null;
	activeGoal: () => ActiveGoal | null;
	setGoalPaused: (value: boolean) => void;
	goalPaused: () => boolean;
	/** Sets the goal to null when a check cleared it (verdict ok/impossible). */
	consumeGoalIfChanged: (previous: ActiveGoal | null) => ActiveGoal | null;
	isAutonomous: () => boolean;
	/** Peek without consuming (submit gate). */
	armedFlag: () => boolean;
	/** /goal clear: returns the prior goal and clears it. */
	clearGoal: () => ActiveGoal | null;
	/** /goal <condition>: set a fresh goal. */
	setActiveGoal: (goal: ActiveGoal) => void;
	/** Used by submit(): clears the armed flag before dispatching a plain goal. */
	takeArmedFlag: () => boolean;
	setArmedFlag: (value: boolean) => void;
	stopLoop: () => boolean;
	configureLoop: (raw: string, args: string[]) => void;
	startAutonomousLoop: (goal: string) => void;
	dispatchContinuation: () => void;
	/** Goal elapsed/paused summary for the status rail render. */
	goalStatus: () => {
		condition: string;
		elapsed: string;
		paused: boolean;
	} | null;
	/** submit(): a plain message while goalPaused unpauses the goal check. */
	unpauseOnPlainMessage: (text: string) => void;
	dispose: () => void;
}

export function createLoopController(deps: LoopControllerDeps): LoopController {
	const {
		runtime,
		turnState,
		runTurnDeps,
		isBusy,
		setBusy,
		setTurnStartMs,
		submit,
		requestRender,
		drainQueued,
		installCompactedSession,
	} = deps;

	let autonomousContinuationArmed = false;
	// Autonomous safety cap (TUI1 parity: SVELKA_AUTONOMOUS_MAX_ITER, default
	// 200) — stops runaway token spend when the loop misses the DONE handoff.
	const autoMaxIterations = Number(process.env.SVELKA_AUTONOMOUS_MAX_ITER) || 200;
	let activeGoal: ActiveGoal | null = null;
	let goalPaused = false;
	let loopState: LoopState | null = null;
	let wakeupTimer: ReturnType<typeof setTimeout> | null = null;
	let watchdogHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	// Orphan-watchdog cleanup (TUI1 parity). A previous autonomous session that
	// crashed (e.g. exit 137) never reached stopLoop, so its launchd watchdog
	// stays loaded and re-fires the OLD goal every 15m, burning tokens. Opening
	// an interactive TUI means a human is here and driving, so a leftover
	// watchdog from a dead session is stale: tear it (and its stale heartbeat)
	// down. Re-entering auto mode reinstalls a fresh one for the current goal.
	// Skipped for watchdog-spawned runs (they are headless and never mount the
	// TUI).
	if (platform() === "darwin" && !process.env.SVELKA_WATCHDOG) {
		if (watchdogPlistExists()) {
			removeWatchdogCron();
			clearHeartbeat();
			// Clear the orphaned continuation record too, so watchdog + continuation
			// state agree and no half-resumed autonomous run lingers (P1d).
			clearContinuation(runtime.ctx.cwd);
		}
	}

	const syncLoopSnapshot = (): void => {
		const active = loopState;
		if (!active) {
			setActiveLoopSnapshot(null, stopLoop);
			return;
		}
		setActiveLoopSnapshot(
			{
				prompt: active.prompt,
				intervalMs: active.intervalMs,
				nextFireAt: active.nextFireAt,
				startedAt: active.startedAt,
				iterations: active.iterations,
				checkpoint: active.checkpoint,
				autonomous: active.autonomous,
			},
			stopLoop,
		);
	};

	const stopLoop = (): boolean => {
		const active = loopState;
		if (active?.timer) clearInterval(active.timer);
		if (wakeupTimer) {
			clearTimeout(wakeupTimer);
			wakeupTimer = null;
		}
		clearWakeup();
		loopState = null;
		autonomousContinuationArmed = false;
		setActiveLoopSnapshot(null, stopLoop);
		if (active?.autonomous) {
			if (watchdogHeartbeatTimer) {
				clearInterval(watchdogHeartbeatTimer);
				watchdogHeartbeatTimer = null;
			}
			clearHeartbeat();
			removeWatchdogCron();
			// Continuation + watchdog stop together — no half-resumed state (P1d).
			clearContinuation(runtime.ctx.cwd);
		}
		return active !== null;
	};

	const autonomousPrompt = (goal: string): string =>
		`AUTONOMOUS MODE. Work continuously on THIS goal until it is fully done:\n\n${goal.trim()}\n\n` +
		"Do the next concrete step without waiting for approval. Stay inside this goal and project. " +
		"When it is truly complete, write a single line DONE to .svelka/loop-checkpoint.md.";

	const runLoopCompact = (active: LoopState): void => {
		if (loopState !== active) return;
		active.phase = "compacting";
		const startedAt = Date.now();
		const id = `loop-compact-${startedAt}`;
		const operation = new AbortController();
		const signal = AbortSignal.any([runtime.signal, operation.signal]);
		runTurnDeps.turnAcRef.current = operation;
		setBusy(true);
		setTurnStartMs(Date.now());
		turnState.apply({ type: "tool_start", id, name: "Compact", preview: "Loop checkpoint…" });
		requestRender();
		void (async () => {
			try {
				const window = readSessionWindow(
					runTurnDeps.sessionRef.current.id,
					runtime.ctx.cwd,
					undefined,
					1200,
				);
				signal.throwIfAborted();
				const compacted = await compact(
					window.messages,
					runTurnDeps.providerRef.current,
					runTurnDeps.modelRef.current,
					{ keepRecent: 6, signal },
				);
				signal.throwIfAborted();
				installCompactedSession(compacted, window.truncated, { id, startedAt });
			} catch (error) {
				turnState.apply({
					type: "tool_finish",
					id,
					content: operation.signal.aborted
						? "Loop compaction interrupted."
						: error instanceof Error ? error.message : String(error),
					isError: true,
				});
				stopLoop();
			} finally {
				if (runTurnDeps.turnAcRef.current === operation) runTurnDeps.turnAcRef.current = null;
				setBusy(false);
				requestRender();
			}
		})();
	};

	const continueLoopAfterTurn = (): void => {
		const active = loopState;
		if (!active || isBusy()) return;
		active.iterations += 1;
		syncLoopSnapshot();
		if (active.autonomous) {
			// Completion was already decided by the single continuation authority
			// from the durable Act. This helper only advances loop policy state;
			// re-reading the legacy DONE sentinel here could contradict a running Act.
			saveContinuation(runtime.ctx.cwd, {
				iterations: active.iterations,
				pid: process.pid,
			});
		}
		if (active.checkpoint) {
			if (active.phase === "main") {
				active.phase = "notes";
				submit(
					"LOOP_CHECKPOINT: Write the important findings, remaining tasks and next step to .svelka/loop-checkpoint.md. Only write that file.",
				);
			} else if (active.phase === "notes") {
				runLoopCompact(active);
			}
			return;
		}
		if (active.intervalMs === null) {
			const wakeup = consumeWakeup();
			const delayMs = wakeup ? Math.max(0, wakeup.delayMs) : 0;
			const nextPrompt = wakeup?.prompt?.trim() ? wakeup.prompt : active.prompt;
			if (wakeupTimer) {
				clearTimeout(wakeupTimer);
				wakeupTimer = null;
			}
			wakeupTimer = setTimeout(() => {
				wakeupTimer = null;
				if (loopState === active && !isBusy()) submit(nextPrompt);
			}, delayMs);
			wakeupTimer.unref?.();
		}
	};

	// Legacy DONE sentinel (kept for visibility/watchdog compatibility): reports
	// whether the model wrote a lone `DONE` to .svelka/loop-checkpoint.md. It is
	// consumed only by resolveAutonomousCompletion; Act-enabled execution never
	// lets the sentinel overrule durable execution state.
	const readDoneSentinel = (): boolean => {
		try {
			const p = join(runtime.ctx.cwd, ".svelka", "loop-checkpoint.md");
			return existsSync(p) && /^DONE\s*$/m.test(readFileSync(p, "utf8"));
		} catch {
			return false;
		}
	};

	// The SINGLE turn-boundary continuation authority (P1c). Replaces the old
	// `if (activeGoal && !goalPaused) runGoalCheck(); else continueLoopAfterTurn();`
	// race. Builds the structured inputs, asks the pure controller for one
	// decision, and enacts it. /goal, /loop and autonomous continuation keep their
	// own policy semantics; the controller coordinates them deterministically.
	// M4: read the AUTHORITATIVE Act completion for an autonomous loop. The Act is
	// execution truth (written by the completion gate, M3); the continuation policy
	// only READS it. When an Act exists it wins over the DONE sentinel and prose;
	// when it does not (legacy session predating Act) we fall back to the old
	// hint-based signal. Never manufactures Act state; best-effort read.
	// LANDING-GATE authority rule: this is only ever called for an AUTONOMOUS
	// (Act-enabled) run. If the durable Act cannot be read — whether
	// latestForSession returns null (open/close persistence failed → no Act on
	// disk) or THROWS (read failure) — the run must NOT silently downgrade to the
	// legacy DONE-sentinel completion authority. It fails closed to "blocked"
	// (resolveAutonomousCompletion with actEnabled=true), which decideContinuation
	// surfaces as a blocked turn rather than a fabricated completion. The legacy
	// DONE hint is reserved for genuine no-Act (old) sessions, never for an
	// Act-enabled run whose Act infrastructure failed.
	const autonomousCompletionFromAct = (): ReturnType<
		typeof resolveAutonomousCompletion
	> => {
		let act: ActCompletionView | null = null;
		try {
			const latest = new ActStore(runtime.ctx.cwd).latestForSession(
				runTurnDeps.sessionRef.current.id,
			);
			if (latest) act = { status: latest.status, outcome: latest.outcome };
		} catch {
			/* read failure: act stays null → fail closed below (NOT legacy) */
		}
		// actEnabled = true: an autonomous run always expected an Act, so a missing
		// Act is an infrastructure failure, not a legacy session.
		return resolveAutonomousCompletion(act, { doneSentinel: readDoneSentinel() }, true);
	};

	const dispatchContinuation = (): void => {
		const currentLoop = loopState;
		const inputs: ContinuationInputs = {
			busy: isBusy(),
			hasQueuedWork: deps.hasQueuedWork(),
			goal: activeGoal ? { active: true, paused: goalPaused } : null,
			loop: currentLoop
				? {
						active: true,
						autonomous: currentLoop.autonomous,
						// This decision runs after the turn; include that completed turn in
						// the cap check so the single authority preserves the prior boundary.
						iterations: currentLoop.autonomous ? currentLoop.iterations + 1 : currentLoop.iterations,
						maxIterations: autoMaxIterations,
						intervalMs: currentLoop.intervalMs,
						checkpoint: currentLoop.checkpoint,
						phase: currentLoop.phase,
						prompt: currentLoop.prompt,
					}
				: null,
			// M4: autonomous completion comes from the AUTHORITATIVE Act. The legacy
			// DONE sentinel is only a fallback inside the resolver for no-Act history.
			autonomousCompletion:
				currentLoop?.autonomous === true ? autonomousCompletionFromAct() : null,
		};
		const decision = decideContinuation(inputs);
		switch (decision.kind) {
			case "runGoalCheck":
				runGoalCheck();
				return;
			case "continue":
				continueLoopAfterTurn();
				return;
			case "stop":
				if (currentLoop?.autonomous && loopState === currentLoop) {
					currentLoop.iterations += 1;
					const completed = decision.completion === "completed";
					stopLoop();
					turnState.apply({
						type: "system",
						content: completed
							? "[autonomous] Goal completed; loop stopped."
							: `[autonomous] ${decision.reason}; loop stopped.`,
						isError: !completed,
					});
					requestRender();
				}
				return;
			case "blocked":
			case "waitForUser":
				// Yield to the user; no autonomous turn is dispatched.
				return;
		}
	};

	const configureLoop = (raw: string, args: string[]): void => {
		if (args.length === 0) {
			turnState.apply({
				type: "system",
				content: loopState
					? `Looping ${loopState.intervalMs === null ? "when idle" : `every ${loopState.intervalMs / 1000}s`}: "${loopState.prompt}". /loop stop to cancel.`
					: "No active loop. /loop <interval> <prompt> to start.",
				isError: false,
			});
			requestRender();
			return;
		}
		if (args[0] === "stop" && args.length === 1) {
			const stopped = stopLoop();
			turnState.apply({
				type: "system",
				content: stopped ? "Loop stopped." : "No active loop to stop.",
				isError: false,
			});
			requestRender();
			return;
		}
		const rawAfter = raw.replace(/^\s*\/loop\s+/i, "");
		const parsed = parseLoopArgs(rawAfter, args);
		if (!parsed.prompt) {
			turnState.apply({
				type: "system",
				content: "Usage: /loop [--checkpoint] [<interval>] <prompt>",
				isError: true,
			});
			requestRender();
			return;
		}
		stopLoop();
		const now = Date.now();
		const active: LoopState = {
			prompt: parsed.prompt,
			intervalMs: parsed.intervalMs,
			checkpoint: parsed.checkpoint,
			phase: "main",
			timer: null,
			autonomous: false,
			iterations: 0,
			startedAt: now,
			nextFireAt: parsed.intervalMs !== null ? now + parsed.intervalMs : null,
		};
		loopState = active;
		if (parsed.intervalMs !== null) {
			active.timer = setInterval(() => {
				if (loopState !== active) return;
				active.nextFireAt = Date.now() + parsed.intervalMs!;
				syncLoopSnapshot();
				if (!isBusy() && active.phase === "main") submit(active.prompt);
			}, parsed.intervalMs);
		}
		syncLoopSnapshot();
		turnState.apply({
			type: "system",
			content: `Looping ${parsed.intervalMs === null ? "when idle" : `every ${parsed.intervalMs / 1000}s`}: "${parsed.prompt}"${parsed.checkpoint ? " [checkpoint]" : ""}.`,
			isError: false,
		});
		requestRender();
		if (parsed.intervalMs === null) submit(parsed.prompt);
	};

	const startAutonomousLoop = (goal: string): void => {
		stopLoop();
		const active: LoopState = {
			prompt: autonomousPrompt(goal),
			intervalMs: null,
			checkpoint: false,
			phase: "main",
			timer: null,
			autonomous: true,
			iterations: 0,
			startedAt: Date.now(),
			nextFireAt: null,
		};
		loopState = active;
		syncLoopSnapshot();
		installWatchdogCron(goal.trim(), runtime.ctx.cwd);
		writeHeartbeat(process.pid, runtime.ctx.cwd, Date.now());
		// Persist the minimal loop-policy record so the iteration cap + owner survive
		// a restart (P1d). M5: the goal and start time are execution truth on the Act
		// (saveContinuation no longer duplicates them).
		saveContinuation(runtime.ctx.cwd, {
			iterations: 0,
			pid: process.pid,
		});
		if (watchdogHeartbeatTimer) clearInterval(watchdogHeartbeatTimer);
		watchdogHeartbeatTimer = setInterval(() => {
			writeHeartbeat(process.pid, runtime.ctx.cwd, Date.now());
		}, 5 * 60_000);
		turnState.apply({
			type: "system",
			content: `[autonomous] Goal-locked loop started: ${goal.trim()}`,
			isError: false,
		});
		requestRender();
		submit(active.prompt);
	};

	const runGoalCheck = (): void => {
		const goal = activeGoal;
		if (!goal || goalPaused || isBusy()) return;
		const checkNo = goal.iterations + 1;
		const operation = new AbortController();
		const signal = AbortSignal.any([runtime.signal, operation.signal]);
		runTurnDeps.turnAcRef.current = operation;
		setBusy(true);
		setTurnStartMs(Date.now());
		turnState.apply({
			type: "system",
			content: `[goal] Checking condition (check ${checkNo})…`,
			isError: false,
		});
		requestRender();
		void (async () => {
			let answer = "";
			let failure: string | null = null;
			try {
				const messages = readSession(
					runTurnDeps.sessionRef.current.id,
					runtime.ctx.cwd,
					undefined,
					1200,
				).filter((message) => message.type === "user" || message.type === "assistant");
				signal.throwIfAborted();
				messages.push({
					type: "user",
					content: buildGoalJudgeMessage(goal.condition),
					timestamp: new Date().toISOString(),
				});
				for await (const event of runQuery({
					provider: runTurnDeps.providerRef.current,
					model: runTurnDeps.modelRef.current,
					systemPrompt: runTurnDeps.systemPromptRef.current,
					maxTokens: 512,
					// The verdict must be a single short JSON object; reasoning
					// effort only adds thinking tokens that can crowd out the
					// answer inside the 512-token cap and hide the verdict from
					// parseGoalVerdict ("no parsable verdict").
					reasoningEffort: "low",
					tools: [],
					executeTool: async () => ({ content: "" }),
					toolIsConcurrencySafe: () => false,
					maxTurns: 1,
					messages,
					permission: {
						config: { mode: "default" },
						ctx: { cwd: runtime.ctx.cwd },
						toolIsReadOnly: () => false,
						onAsk: async () => "allow",
					},
					compact: { enabled: true },
					signal,
				})) {
					if (event.type === "text" && event.content) {
						answer = (answer + event.content).slice(-8_000);
					}
				}
			} catch (error) {
				failure = operation.signal.aborted
					? "goal check interrupted"
					: error instanceof Error ? error.message : String(error);
			} finally {
				if (runTurnDeps.turnAcRef.current === operation) runTurnDeps.turnAcRef.current = null;
				setBusy(false);
			}
			if (activeGoal !== goal) {
				requestRender();
				return;
			}
			const verdict = failure === null ? parseGoalVerdict(answer) : null;
			try {
				appendMessage(runTurnDeps.sessionRef.current, {
					type: "system",
					content: formatGoalRecord("check", goal.condition, {
						checkNo,
						verdict: verdict ?? undefined,
						error: verdict === null ? (failure ?? "no parsable verdict") : undefined,
					}),
				});
			} catch {
				/* best-effort audit record */
			}
			if (verdict === null) {
				goal.judgeErrors += 1;
				turnState.apply({
					type: "system",
					content: `⚠️ [goal] Check failed (${failure ?? "no parsable verdict"}). Goal stays active.`,
					isError: true,
				});
				drainQueued();
				requestRender();
				return;
			}
			goal.iterations = checkNo;
			goal.lastReason = verdict.reason || undefined;
			goal.judgeErrors = 0;
			if (verdict.ok || verdict.impossible) {
				activeGoal = null;
				turnState.apply({
					type: "system",
					content: verdict.impossible
						? `✗ Goal marked impossible: ${verdict.reason || goal.condition}`
						: `🎉 ✔ Goal achieved: "${goal.condition}" (${checkNo} check(s), ${formatGoalElapsed(Date.now() - goal.setAt)})`,
					isError: verdict.impossible,
				});
				drainQueued();
				requestRender();
				return;
			}
			turnState.apply({
				type: "system",
				content: `🔄 [goal] Not met (check ${checkNo}): ${verdict.reason || "condition does not hold yet"}`,
				isError: false,
			});
			if (!drainQueued()) {
				setTimeout(() => {
					if (activeGoal === goal && !goalPaused && !isBusy()) {
						submit(buildGoalContinuePrompt(goal.condition, verdict.reason || "not met"));
					}
				}, 0);
			}
			requestRender();
		})();
	};

	const controller: LoopController = {
		loopState: () => loopState,
		activeGoal: () => activeGoal,
		setGoalPaused: (value) => {
			goalPaused = value;
		},
		goalPaused: () => goalPaused,
		consumeGoalIfChanged: (previous) => activeGoal ?? previous,
		isAutonomous: () => loopState?.autonomous === true,
		armedFlag: () => autonomousContinuationArmed,
		clearGoal: () => {
			const prior = activeGoal;
			activeGoal = null;
			goalPaused = false;
			return prior;
		},
		setActiveGoal: (goal) => {
			activeGoal = goal;
		},
		takeArmedFlag: () => {
			const value = autonomousContinuationArmed;
			autonomousContinuationArmed = false;
			return value;
		},
		setArmedFlag: (value) => {
			autonomousContinuationArmed = value;
		},
		stopLoop,
		configureLoop,
		startAutonomousLoop,
		dispatchContinuation,
		goalStatus: () =>
			activeGoal
				? {
						condition: activeGoal.condition,
						elapsed: formatGoalElapsed(Date.now() - activeGoal.setAt),
						paused: goalPaused,
					}
				: null,
		unpauseOnPlainMessage: (text) => {
			if (activeGoal && goalPaused && !text.startsWith("/")) goalPaused = false;
		},
		dispose: () => {
			stopLoop();
		},
	};
	return controller;
}
