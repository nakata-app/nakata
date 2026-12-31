/**
 * runTurn: the engine turn loop (extracted from React - Phase A).
 *
 * Moved from index.tsx: takes RunTurnDeps instead of Root closures.
 * Behavior is IDENTICAL (no regression - peer coordination).
 */

import { existsSync, readFileSync, unlinkSync } from "fs";
import { homedir } from "os";
import { readManualVerdictFromEnv } from "../../advisor/manual-source.ts";
import { createAdvisorRuntime } from "../../advisor/runtime.ts";
import {
	compact,
	compactObservationDilation,
	estimateTokens,
	resolveCompactionThreshold,
	shouldCompact,
	trimToolOutputs,
} from "../../agent/compaction.ts";
import type { EngineEvent } from "../../agent/engine.ts";
import { messageListChars } from "../../agent/engine-working-set.ts";
import { runQuery } from "../../agent/query.ts";
import { loadTaskRuleArchive, saveTaskRuleArchive, syncTaskRuleArchive } from "../../agent/task-intent.ts";
import { detectUltrathink, ultrathinkMaxTokens } from "../../agent/ultrathink.ts";
import {
	defaultVerificationModel,
	formatVerdictCard,
	runVerification,
} from "../../agent/verification.ts";
import { loadTaskState, saveWorkState } from "../../agent/workstate.ts";
import { promoteArtifactsInMessages } from "../../artifacts/extract.ts";
import { expandAtMentions, extractDroppedImages } from "../../cli/at-mention.ts";
import {
	isWorkflowBrief,
	mandatoryDispatchNudge,
	ultraDispatchNudge,
} from "../../director/mandatory-dispatch.ts";
import { buildWorkflowSystemSection } from "../../director/workflow.ts";
import { frameHookContext } from "../../hooks/context.ts";
import type { HookManager } from "../../hooks/manager.ts";
import { processUserMessage } from "../../instruction-compiler/index.ts";
import type { UserTurnAuthority } from "../../instruction-compiler/types.ts";
import { clearTurnAuthorityGate, setTurnAuthorityGate } from "../../permission/mode.ts";
import type { PermissionConfig } from "../../permission/types.ts";
import { notifyCompaction } from "../../provider/cache-guard.ts";
import { runtimeEffort } from "../../provider/index.ts";
import type { LLMProvider } from "../../provider/provider.ts";
import {
	formatClosedSessionsCard,
	isConnectionDropError,
	listClosedSessionDigests,
} from "../../session/closed-digest.ts";
import { readSessionAsync, readSessionWindowAsync, rewriteSession } from "../../session/store.ts";
import type { SessionHandle } from "../../session/types.ts";
import { makeExecuteTool, type ToolRegistry } from "../../tools/registry.ts";
import type { ToolContext } from "../../tools/types.ts";
import { getActiveWireSession } from "../../tools/wire.ts";
import {
	clearPendingWireReplyTargets,
	takeWireReplyTargets,
} from "../../tools/wire-listener-singleton.ts";
import { findOwnedRequest } from "../../tools/wire-message-ledger.ts";
import { sendDurable } from "../../tools/wire-outbox.ts";
import type {
	CompletionRequest,
	ConversationMessage,
	ImageContent,
	ToolCall,
	ToolDefinition,
} from "../../types/core.ts";
import { releaseTurnMemoryWithInk } from "../../utils/memory-pressure.ts";
import { StreamingText } from "../../utils/streaming-text.ts";
import type { TuiRuntime } from "./index.tsx";
import { loadModelName } from "./modelPersist.ts";
import {
	applyEngineEvent,
	coalescePendingEngineEvent,
	STREAM_RENDER_INTERVAL_MS,
	STREAM_RENDER_INTERVAL_MS_SOLID,
	shouldFlushFirstStreamFrame,
} from "./reducer.ts";
import type { DisplayMessage } from "./types.ts";
import { SuccessfulWriteTracker } from "./write-verification.ts";

const COMPACT_FAILURE_BACKOFF_BASE_MS = 120_000;
const COMPACT_FAILURE_BACKOFF_MAX_MS = 300_000;
const COMPACT_BACKOFF_FORCE_RATIO = 1.35;
const TIER2_AGED_TOOL_MAX_CHARS = 2_000;
const TIER2_RECENT_TOOL_MAX_CHARS = 12_000;
const TIER2_MIN_SAVINGS_TOKENS = 512;

interface PreTurnCompactBackoff {
	untilMs: number;
	failures: number;
	lastReason: string;
}

const preTurnCompactBackoffs = new Map<string, PreTurnCompactBackoff>();

function compactBackoffKey(cwd: string, sessionId: string, model: string): string {
	return `${cwd}\0${sessionId}\0${model}`;
}

export function clearPreTurnCompactBackoff(
	cwd: string,
	sessionId: string,
	model?: string,
): void {
	if (model !== undefined) {
		preTurnCompactBackoffs.delete(compactBackoffKey(cwd, sessionId, model));
		return;
	}
	const prefix = `${cwd}\0${sessionId}\0`;
	for (const key of preTurnCompactBackoffs.keys()) {
		if (key.startsWith(prefix)) preTurnCompactBackoffs.delete(key);
	}
}

export function resetPreTurnCompactBackoffForTest(): void {
	preTurnCompactBackoffs.clear();
}

function applyTier2ToolTrim(messages: ConversationMessage[]): ConversationMessage[] {
	const dilated = compactObservationDilation(messages, {
		thresholdTokens: 0,
		keepRecent: 6,
		dilatedMaxChars: TIER2_AGED_TOOL_MAX_CHARS,
	}).messages;
	return trimToolOutputs(dilated, TIER2_RECENT_TOOL_MAX_CHARS);
}

export interface RunTurnDeps {
	ctx: ToolContext;
	model: string;
	maxTokens: number;
	registry: ToolRegistry;
	permConfig: PermissionConfig;
	runtime: TuiRuntime;
	setMessages: (updater: (m: DisplayMessage[]) => DisplayMessage[]) => void;
	setContextTokens: (n: number) => void;
	sessionRef: { current: SessionHandle };
	modelRef: { current: string };
	providerRef: { current: LLMProvider };
	systemPromptRef: { current: string };
	keepaliveSnapshotRef?: {
		current: {
			sessionId: string;
			model: string;
			systemPrompt: string;
			messages: ConversationMessage[];
			tools: ToolDefinition[];
			reasoningEffort?: CompletionRequest["reasoningEffort"];
		} | null;
	};
	turnAcRef: { current: AbortController | null };
	pendingRef: { current: string[] };
	pendingSystemRef?: { current: string[] };
	contextTokens: number;
	hooks: HookManager;
	refreshUsage: () => void;
	voiceOutRef: { current?: unknown };
	onPermission: (call: ToolCall) => Promise<"allow" | "deny">;
	speakResponse: (text: string) => void;
	isCommandAttempt: (prompt: string) => boolean;
	setQueued: (q: string[]) => void;
	steering: { signal: () => AbortSignal; acknowledge: () => void } | null;
	rolloverCompactedSession?: (
		previous: SessionHandle,
		compacted: ConversationMessage[],
	) => SessionHandle;
	/** Optional raw engine-event sink for the immediate-mode TUI. The React TUI
	 *  renders via setMessages; the core TUI feeds these events into its own
	 *  bounded TurnState instead. When set, non-system reducer work and 16ms
	 *  Ink render sleeps on setMessages are skipped unless legacyTranscriptSetMessages
	 *  is true, while system notices still flow through setMessages. */
	onEngineEvent?: (ev: EngineEvent) => void;
	/** Opt-in for hybrid callers that also consume assistant/tool DisplayMessages
	 *  from setMessages alongside onEngineEvent. */
	legacyTranscriptSetMessages?: boolean;
}

export async function runTurn(
	deps: RunTurnDeps,
	prompt: string,
	turnImages?: (ImageContent & { name: string })[],
	effortOverride?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode",
	internalSystem = false,
): Promise<void> {
	// Capture before hooks/compiler await: /clear or /resume cannot retarget this turn.
	let handle = deps.sessionRef.current;
	// Preflight is part of the turn: Esc must cancel interpretation and Git too.
	const turnAc = new AbortController();
	deps.turnAcRef.current = turnAc;
	const turnSignal = AbortSignal.any([deps.runtime.signal, turnAc.signal]);
	try {
	if (turnSignal.aborted) return;
	const userMessage = prompt;
	if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
		const fs = require("node:fs") as typeof import("node:fs");
		const c = ((globalThis as any).__runTurnCnt =
			((globalThis as any).__runTurnCnt || 0) + 1);
		fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} runTurn #${c}\n`);
	}
	const mark = (step: string): void => {
		if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
			const fs = require("node:fs") as typeof import("node:fs");
			fs.appendFileSync(
				"/tmp/nakata-spin.log",
				`${Date.now()} runTurn.${step}\n`,
			);
		}
	};
	mark("enter");
	// Expose the user prompt to PostToolUse hooks (e.g. proof-chain's hook-runner
	// reads _NAKATA_LAST_PROMPT to include in the commit provenance hash).
	if (!internalSystem) process.env._NAKATA_LAST_PROMPT = prompt.slice(0, 2000);
	// @-file mention expansion: attach referenced file
	// contents so the model sees them without a separate Read. The on-screen
	// user message keeps the original text; only the model prompt (and the
	// persisted history) carries the expansion, consistent with headless.
	if (!internalSystem) {
		// Drag-dropped images: a dragged file pastes a bare/quoted absolute path
		// (no "@"), so handle it before @-mention expansion. Pull the image out,
		// swap its path for an [Image #n] placeholder, and attach it to the turn.
		// Numbering continues after the chips already attached to this turn.
		const dropped = extractDroppedImages(
			prompt,
			deps.ctx.cwd,
			(turnImages?.length ?? 0) + 1,
		);
		if (dropped.images.length > 0) {
			prompt = dropped.text;
			turnImages = [...(turnImages ?? []), ...dropped.images];
			deps.setMessages((m) => [
				...m,
				{
					kind: "system",
					text: `attached ${dropped.images.length} dropped image(s): ${dropped.images.map((i) => i.name).join(", ")}`,
				},
			]);
		}
		for (const err of dropped.errors) {
			deps.setMessages((m) => [
				...m,
				{ kind: "system", text: `Error attaching dropped ${err}` },
			]);
		}
		const at = expandAtMentions(prompt, deps.ctx.cwd);
		if (at.attached.length > 0) {
			prompt = at.text;
			deps.setMessages((m) => [
				...m,
				{
					kind: "system",
					text: `@ attached ${at.attached.length} file(s): ${at.attached.join(", ")}`,
				},
			]);
		}
		// Image @-mentions: accumulate into turnImages so they are sent with the turn.
		if (at.images.length > 0) {
			turnImages = [...(turnImages ?? []), ...at.images];
			deps.setMessages((m) => [
				...m,
				{
					kind: "system",
					text: `@ attached ${at.images.length} image(s): ${at.images.map((i) => i.name).join(", ")}`,
				},
			]);
		}
		// Error @-mentions: surface clearly, never silently fail.
		for (const err of at.errors) {
			deps.setMessages((m) => [
				...m,
				{ kind: "system", text: `Error attaching @${err}` },
			]);
		}
	}
	mark("after-mentions");
	// UserPromptSubmit hook (parity with headless): let a hook filter/augment the
	// prompt or halt the turn. The TUI previously skipped this entirely, a real
	// gap, since a hook a user relies on for filtering/audit did nothing in the TUI.
	if (!internalSystem && deps.hooks.hasAnyHooks) {
		const submit = await deps.hooks.run("UserPromptSubmit", { prompt });
		if (submit.blocked || submit.stop) {
			const why = submit.reason ?? submit.stopReason;
			deps.setMessages((m) => [
				...m,
				{
					kind: "system",
					text: `UserPromptSubmit hook ${submit.blocked ? "blocked" : "stopped"} the prompt${why ? `: ${why}` : "."}`,
				},
			]);
			return;
		}
		if (submit.additionalContext) {
			prompt = `${prompt}\n\n${frameHookContext(submit.additionalContext)}`;
		}
	}
	mark("after-hooks");
	if (turnSignal.aborted) return;
	// Fail-safe: clear any turn-authority gate left over from a prior turn BEFORE
	// this turn resolves its own authority. If the compiler is disabled or the
	// prompt is a slash command (gate never armed below), the gate must default to
	// null so autonomous tools are NOT accidentally blocked — and a prior
	// conversational turn can never leave a stale block armed.
	clearTurnAuthorityGate();
	let authorizesWork = true;
	let turnAuthority: UserTurnAuthority | undefined;
	// Instruction Compiler appends a compact stateful execution instruction to the
	// MODEL prompt only. It is enabled by default and can be disabled with
	// SVELKA_COMPILE_INSTRUCTIONS=0; failures leave the prompt unchanged.
	if (!internalSystem && process.env.SVELKA_COMPILE_INSTRUCTIONS !== "0" && !prompt.startsWith("/")) {
		try {
			const provider = deps.providerRef.current;
			const model = deps.modelRef.current;
			const complete = async (systemPrompt: string, userText: string, options?: { signal?: AbortSignal }): Promise<string> =>
				provider.completeSync({
					signal: options?.signal,
					model,
					systemPrompt,
					messages: [{ type: "user", content: userText, timestamp: new Date().toISOString() }],
					tools: [],
					maxTokens: 1024,
					temperature: 0,
				});
			const result = await processUserMessage(deps.ctx.cwd, prompt, { complete, sessionId: handle.id, signal: turnSignal });
			if (turnSignal.aborted) return;
			authorizesWork = result.authorizesWork;
			turnAuthority = result.authority;
			// DEFENSE-IN-DEPTH: arm the permission-engine turn-authority gate from the
			// resolved ExecutionAuthority. This makes authorizesWork a REAL runtime
			// execution boundary (mutating/autonomous tools are structurally blocked
			// for a conversational turn), not just prompt metadata. USER-ORIGIN only:
			// this code path runs solely for user-typed turns, so peer/Wire autonomy
			// is untouched. The gate is cleared at turn end (below + entry finally).
			setTurnAuthorityGate(result.authority.authority, result.authority.kind);
			// TASK-BOUNDARY GATE: only append a compiled task context when THIS turn
			// actually authorizes work (TASK/CONTINUE). A conversational turn
			// (SOCIAL/QUESTION/CANCEL → NONE) must reach the model as the
			// user's plain words, so stale task state can never make "selam" resume
			// an abandoned disk scan. This is the structural fix, not a prompt hint.
			if (
				!result.conversational &&
				result.compiledInstruction &&
				result.compiledInstruction !== prompt
			) {
				prompt = `${prompt}\n\n[compiled task context]\n${result.compiledInstruction}`;
			}
			// Developer explain mode (--explain-instruction / SVELKA_EXPLAIN_INSTRUCTION):
			// surface the FULL interpretation so a wrong reading can be diagnosed.
			// Regular users never see any of this; it is opt-in on top of an already
			// opt-in compiler.
			if (process.env.SVELKA_EXPLAIN_INSTRUCTION === "1") {
				const { explainInstruction } = await import("../../instruction-compiler/index.ts");
				deps.setMessages((m) => [
					...m,
					{
						kind: "system",
						text: `[instruction-compiler · explain]\n${explainInstruction(result.state, result.delta, result.compiledInstruction)}`,
					},
				]);
			} else if (process.env.SVELKA_COMPILE_DEBUG === "1") {
				// Task-boundary observability: why the planner/tools were allowed or
				// blocked for this turn. Kept behind the debug flag; never floods the TUI.
				const a = result.authority;
				const authDiag =
					`kind=${a.kind} authority=${a.authority} authorizesWork=${result.authorizesWork}` +
					`${a.resumedTaskId ? ` resumed=${a.resumedTaskId}` : ""}` +
					`${a.authorizedTaskId ? ` task=${a.authorizedTaskId}` : ""} · ${a.reason}`;
				deps.setMessages((m) => [
					...m,
					{
						kind: "system",
						text: `[instruction-compiler] source=${result.source} tokens=${result.approxTokens} · ${authDiag}${result.changes.length ? ` · ${result.changes.join("; ")}` : ""}`,
					},
				]);
			}
		} catch {
			if (turnSignal.aborted) return;
			/* opt-in feature must never break a turn (§51/§52): leave prompt as-is */
		}
	}
	mark("after-compiler");
	// Bound the in-memory session view so a session that has grown huge over
	// many turns cannot balloon the process footprint past the swap-guard kill
	// threshold at turn start. The on-disk history is NOT truncated here —
	// compactAndPersist shrinks it later; this cap only bounds the in-memory
	// view. Overridable via env (mirrors headless.ts).
	const maxTail = Number.parseInt(
		process.env.SVELKA_RESUME_MAX_MESSAGES ?? "1200",
		10,
	);
	const boundedTail = Number.isFinite(maxTail) && maxTail > 0 ? maxTail : 1200;
	const priorWindow = await readSessionWindowAsync(
		handle.id,
		deps.ctx.cwd,
		undefined,
		boundedTail,
	);
	let prior = priorWindow.messages as ConversationMessage[];
	// If the on-disk history was larger than our bounded read, the view is
	// truncated: never overwrite the prior session in place, roll over cleanly
	// onto a new compacted continuation session when supported (archiving the
	// old >1200 session untouched for /resume), or fall back to in-memory compaction.
	let priorCapped = priorWindow.truncated;
	mark("after-read-session");
	// Auto-compaction must PERSIST: the next turn reloads from disk, so an
	// in-memory-only compaction (runQuery's) would be undone. When the history
	// is large, summarise + rewrite the session here, before the turn. The gate
	// uses the provider's REAL last-turn input count (deps.contextTokens) when known,
	// unless an interrupted in-memory compaction left deps.contextTokens far below
	// the uncompacted disk history.
	// --- 2026-08-06: footprint-tetikli compact istegi ---
	// swap-guard.sh, hedef surecin footprint'i FOOT_COMPACT_MB esigini asinca
	// ~/.svelka/compact-request dosyasini yazar (jetsam footprint'e gore oldurur;
	// token esigi asilmadan footprint siserse bu istek compact'i tetikler).
	// Burada dosyayi okuyup sileriz; varsa footprint yuksek demektir, compact et.
	const compactReqPath = `${homedir()}/.svelka/compact-request`;
	let footprintRequested = false;
	try {
		if (existsSync(compactReqPath)) {
			const req = readFileSync(compactReqPath, "utf8").trim();
			unlinkSync(compactReqPath);
			footprintRequested = true;
			mark(`footprint-compact-request: ${req}`);
		}
	} catch {
		/* dosya okunamazsa sessiz gec — compact zaten token esigiyle de tetiklenir */
	}
	const estPriorTokens = estimateTokens(prior);
	const compactThreshold = resolveCompactionThreshold({ model: deps.model });
	const effectiveActualTokens =
		deps.contextTokens > 0 &&
		!(estPriorTokens > compactThreshold && deps.contextTokens < estPriorTokens * 0.35)
			? deps.contextTokens
			: undefined;
	const canPersistCompaction = !priorCapped || Boolean(deps.rolloverCompactedSession);
	let preTurnCompacted = false;
	let compactSummaryBackedOff = false;
	const needsPreTurnCompaction =
		canPersistCompaction &&
		(priorCapped ||
			footprintRequested ||
			shouldCompact(prior, { actualTokens: effectiveActualTokens, model: deps.model }));
	if (needsPreTurnCompaction) {
		const backoffKey = compactBackoffKey(deps.ctx.cwd, handle.id, deps.model);
		const activeBackoff = preTurnCompactBackoffs.get(backoffKey);
		const currentTokens = effectiveActualTokens ?? estPriorTokens;
		const forceThroughBackoff =
			priorCapped ||
			footprintRequested ||
			currentTokens >= Math.floor(compactThreshold * COMPACT_BACKOFF_FORCE_RATIO);
		if (activeBackoff && Date.now() < activeBackoff.untilMs && !forceThroughBackoff) {
			// Skip repeating failing Tier-1 summary calls every consecutive turn;
			// silently trim oversized tool outputs in-memory if they grew again.
			compactSummaryBackedOff = true;
			const tier2 = applyTier2ToolTrim(prior);
			const afterTokens = estimateTokens(tier2);
			if (estPriorTokens - afterTokens >= TIER2_MIN_SAVINGS_TOKENS) {
				if (priorCapped && deps.rolloverCompactedSession) {
					handle = deps.rolloverCompactedSession(handle, tier2);
					priorCapped = false;
				} else if (!priorCapped) {
					rewriteSession(handle, tier2);
				}
				notifyCompaction(deps.model);
				deps.setContextTokens(afterTokens);
				prior = tier2;
				preTurnCompacted = true;
			}
		} else {
			const compactId = `auto-compact-${Date.now()}`;
			const skipLegacyTranscriptUpdates = Boolean(deps.onEngineEvent) && !deps.legacyTranscriptSetMessages;
			const settleCompact = (content: string, isError: boolean): void => {
				const event: EngineEvent = {
					type: "tool_result",
					toolResult: { toolCallId: compactId, content, isError },
				};
				deps.onEngineEvent?.(event);
				if (!skipLegacyTranscriptUpdates) {
					deps.setMessages((current) => applyEngineEvent(current, event));
				}
			};
			try {
				deps.onEngineEvent?.({
					type: "tool_call",
					toolCall: { id: compactId, name: "Compact", input: { preview: "Compacting…" } },
				});
				if (!skipLegacyTranscriptUpdates) {
					deps.setMessages((current) =>
						applyEngineEvent(current, {
							type: "tool_call",
							toolCall: { id: compactId, name: "Compact", input: { preview: "Compacting…" } },
						}),
					);
				}
				if (deps.hooks.hasAnyHooks) {
					await deps.hooks.run("PreCompact", {
						trigger: footprintRequested ? "footprint" : "auto",
					});
				}
				const workState = loadTaskState(deps.ctx.cwd, handle.id);
				const syncedRules = syncTaskRuleArchive(prior, {
					cwd: deps.ctx.cwd,
					sessionId: handle.id,
				}).snapshot();
				const compacted = await compact(
					prior,
					deps.providerRef.current,
					deps.model,
					{
						keepRecent: 6,
						signal: turnSignal,
						workState,
						taskRules: syncedRules,
						onWorkStateUpdate: (update) => {
							try {
								saveWorkState(deps.ctx.cwd, update, handle.id);
							} catch {
								/* best-effort; the compacted session is already being rewritten */
							}
						},
					},
				);
				turnSignal.throwIfAborted();
				preTurnCompactBackoffs.delete(backoffKey);
				if (priorCapped && deps.rolloverCompactedSession) {
					const priorRules = loadTaskRuleArchive(deps.ctx.cwd, handle.id);
					handle = deps.rolloverCompactedSession(handle, compacted);
					if (priorRules) saveTaskRuleArchive(deps.ctx.cwd, handle.id, priorRules);
					priorCapped = false;
				} else {
					rewriteSession(handle, compacted);
				}
				notifyCompaction(deps.model);
				const priorTokens = estPriorTokens;
				const afterTokens = estimateTokens(compacted);
				deps.setContextTokens(afterTokens);
				prior = compacted;
				preTurnCompacted = true;
				settleCompact(
					`Context compacted (${priorTokens.toLocaleString("tr-TR")} → ${afterTokens.toLocaleString("tr-TR")} tokens estimate; prior session retained for /resume).`,
					false,
				);
			} catch (error) {
				// The failure is non-fatal for the turn, but the visible Compact action
				// must still settle. Leaving it live keeps its elapsed timer running.
				if (turnSignal.aborted) {
					settleCompact("Compaction interrupted; continuing with existing context.", true);
				} else {
					const failures = (activeBackoff?.failures ?? 0) + 1;
					const backoffMs = Math.min(
						COMPACT_FAILURE_BACKOFF_MAX_MS,
						COMPACT_FAILURE_BACKOFF_BASE_MS * failures,
					);
					const rawReason = error instanceof Error ? error.message : String(error ?? "");
					const cleanReason =
						rawReason.replace(/\s+/g, " ").trim().slice(0, 220) || "unknown error";
					preTurnCompactBackoffs.set(backoffKey, {
						untilMs: Date.now() + backoffMs,
						failures,
						lastReason: cleanReason,
					});
					compactSummaryBackedOff = true;

					const tier2 = applyTier2ToolTrim(prior);
					const afterTokens = estimateTokens(tier2);
					let trimmedNote = "";
					if (estPriorTokens - afterTokens >= TIER2_MIN_SAVINGS_TOKENS) {
						if (priorCapped && deps.rolloverCompactedSession) {
							handle = deps.rolloverCompactedSession(handle, tier2);
							priorCapped = false;
						} else if (!priorCapped) {
							rewriteSession(handle, tier2);
						}
						notifyCompaction(deps.model);
						deps.setContextTokens(afterTokens);
						prior = tier2;
						preTurnCompacted = true;
						trimmedNote = `; applied Tier-2 trim (${estPriorTokens.toLocaleString("tr-TR")} → ${afterTokens.toLocaleString("tr-TR")} est. tokens)`;
					}
					const mins = Math.max(1, Math.round(backoffMs / 60_000));
					settleCompact(
						`Compaction failed (${cleanReason})${trimmedNote}; next auto-compact retry after ${mins}m backoff.`,
						true,
					);
				}
			}
		}
	}
	mark("after-compact");
	if (turnSignal.aborted) return;
	// Tools must observe the per-turn signal too. The boot context carries only
	// the process-lifetime signal, which left an in-flight tool running after a
	// steering submit had aborted the provider/agent loop.
	const turnCtx: ToolContext = {
		...deps.ctx,
		taskSessionId: handle.id,
		swarmSessionId: handle.id,
		signal: turnSignal,
		steeringSignal: deps.steering?.signal(),
		dispatchZeus: deps.ctx.dispatchZeus
			? (tasks, options) =>
					deps.ctx.dispatchZeus!(tasks, {
						...options,
						signal: turnSignal,
					})
			: undefined,
		// Background dispatch joins the turn signal too: parent Esc aborts the
		// workers mid-turn, and runQuery teardown cancels owned sessions that
		// outlive an aborted turn. A naturally ending turn leaves them running.
		dispatchZeusBackground: deps.ctx.dispatchZeusBackground
			? (tasks, options) =>
					deps.ctx.dispatchZeusBackground!(tasks, {
						...options,
						signal: turnSignal,
					})
			: undefined,
		// RememberPreference needs the session id (two-session promotion) and a
		// user-visible channel for its "✓ Preference saved/learned" notice.
		corrections: {
			sessionId: handle.id,
			userMessage,
			onNotice: (message) =>
				deps.setMessages((current) => [
					...current,
					{ kind: "system", text: message },
				]),
		},
	};
	const envEffort = process.env.SVELKA_EFFORT?.trim().toLowerCase();
	// The TUI defaults to medium even when SVELKA_EFFORT is unset. Keep that
	// visible choice explicit on every normal request instead of letting each
	// provider fall back to its own (possibly much slower) global default.
	const selectedEffort = effortOverride ?? runtimeEffort() ?? "medium";
	const isUltra =
		selectedEffort === "ultracode" ||
		detectUltrathink(prompt) ||
		envEffort === "ultracode";
	const initialBaseSystemPrompt = deps.systemPromptRef.current;
	const ultraSystemPrompt = isUltra
		? `${initialBaseSystemPrompt}\n\n${buildWorkflowSystemSection()}`
		: initialBaseSystemPrompt;
	const syncLiveSystemPrompt = (reqSystemPrompt: string): string => {
		const liveBase = deps.systemPromptRef.current;
		if (liveBase === initialBaseSystemPrompt) return reqSystemPrompt;
		if (reqSystemPrompt.startsWith(initialBaseSystemPrompt)) {
			return `${liveBase}${reqSystemPrompt.slice(initialBaseSystemPrompt.length)}`;
		}
		return reqSystemPrompt;
	};
	// Mandatory dispatch steering (mirrors headless): the model must open with
	// an orchestrator (Fleet/Zeus/Nest/Workflow) on complex work instead of
	// grinding inline. Ultracode effort explicitly asks for orchestration, so
	// it always nudges; command-driven turns already carry a brief and skip.
	const dispatchHint = internalSystem || !authorizesWork ? null : isWorkflowBrief(prompt)
		? null
		: (mandatoryDispatchNudge(prompt) ?? (isUltra ? ultraDispatchNudge() : null));
	const effectivePrompt = dispatchHint ? `${prompt}\n\n${dispatchHint}` : prompt;
	// Live provider facade (mid-turn /model + /effort): read the CURRENT chain
	// and model name at EVERY provider call instead of freezing them at turn
	// start, so a switch made while this turn runs takes effect from the very
	// next API call. Keep systemPrompt in lockstep with modelRef so a mid-turn
	// switch never warms cache on (newModel, oldSystemPrompt) and breaks next turn.
	const liveProvider: LLMProvider = {
		get type() {
			return deps.providerRef.current.type;
		},
		get model() {
			return deps.modelRef.current;
		},
		complete: (req) =>
			deps.providerRef.current.complete({
				...req,
				model: deps.modelRef.current,
				systemPrompt: syncLiveSystemPrompt(req.systemPrompt),
			}),
		completeSync: (req) =>
			deps.providerRef.current.completeSync({
				...req,
				model: deps.modelRef.current,
				systemPrompt: syncLiveSystemPrompt(req.systemPrompt),
			}),
		healthCheck: () => deps.providerRef.current.healthCheck(),
		listModels: () => deps.providerRef.current.listModels(),
	};
	// Advisor Bridge runtime activation (opt-in via settings.advisor.enabled).
	// Built per turn so the goal is this turn's prompt; taskId is the stable
	// session id. Status lines surface as transient system messages through the
	// SAME applyEngineEvent/setMessages path everything else uses (no parallel UI).
	// Disabled → null → zero change to the turn. Manual verdicts come from the
	// env/file source until the browser provider (M2); no interactive dependency.
	const advisorRuntime = createAdvisorRuntime(deps.runtime.settings ?? {}, {
		cwd: deps.ctx.cwd,
		taskId: handle.id,
		goal: prompt.slice(0, 200),
		onStatus: (line) =>
			deps.setMessages((m) => [...m, { kind: "system", text: line }]),
		onDiagnostic: (line) =>
			deps.setMessages((m) => [...m, { kind: "system", text: line }]),
		signal: turnSignal,
		manualVerdictSource: readManualVerdictFromEnv(),
	});

	mark("before-runQuery");
	const priorChars = messageListChars(prior);
	const events = runQuery({
		provider: liveProvider,
		model: deps.model,
		autoRoute: process.env.NAKATA_ADAPTIVE_ROUTER === "1",
		modelPinned: Boolean(process.env.SVELKA_MODEL || loadModelName()),
		systemPrompt: ultraSystemPrompt,
		maxTokens: isUltra
			? Math.min(deps.maxTokens * 3, 32000)
			: ultrathinkMaxTokens(deps.maxTokens, prompt),
		reasoningEffort: isUltra ? "ultracode" : selectedEffort,
		// Getter: EnableMcp mid-turn registers tools for the next provider call.
		// Tiered mode narrows this to the visible set (== full list when off).
		// Defensive access: test doubles may implement only toDefinitions().
		tools: () =>
			deps.registry.toVisibleDefinitions?.() ?? deps.registry.toDefinitions(),
		executeTool: makeExecuteTool(
			deps.registry,
			turnCtx,
			(call, chunk) => {
				// Live partial output from a running tool → engine event stream.
				// The TUI2 sink renders it into the tool overlay; the legacy reducer
				// path (below) keeps both views in sync during migration.
				if (!chunk.trim()) return;
				deps.onEngineEvent?.({
					type: "tool_output",
					toolOutput: { toolCallId: call.id, chunk },
				});
				if (!deps.onEngineEvent || deps.legacyTranscriptSetMessages) {
					deps.setMessages((m) =>
						applyEngineEvent(m, {
							type: "tool_output",
							toolOutput: { toolCallId: call.id, chunk },
						}),
					);
				}
			},
			deps.runtime?.isolationHooks,
		),
		toolIsConcurrencySafe: (name) =>
			deps.registry.get(name)?.concurrencySafe ?? false,
		messages: [
			...prior,
			{
				type: internalSystem ? "system" : "user",
				content: effectivePrompt,
				...(turnImages && turnImages.length > 0
					? { images: turnImages.map(({ name: _n, ...img }) => img) }
					: {}),
			},
		],
		persistInputMessage: internalSystem ? { type: "system", content: effectivePrompt } : undefined,
		permission: {
			config: deps.permConfig,
			ctx: { cwd: deps.ctx.cwd },
			toolIsReadOnly: (name) => deps.registry.get(name)?.readOnly ?? false,
			onAsk: deps.onPermission,
		},
		session: { handle, cwd: deps.ctx.cwd },
		corrections: {
			userMessage,
			onNotice: (message) =>
				deps.setMessages((current) => [
					...current,
					{ kind: "system", text: message },
				]),
		},
		hooks: deps.hooks,
		shadowCapture: deps.runtime.shadowCapture,
		shadowPriors: deps.runtime.shadowPriors,
		retry: { maxRetries: 3 },
		doomLoopPolicy: process.env.SVELKA_DOOM_LOOP_POLICY === "stop" ? "stop" : "recover",
		turnAuthority,
		// Pre-turn compaction already ran (and persisted) above when needed; keep
		// intraRun enabled unless Tier-1 compaction just failed or is in backoff
		// so the engine does not re-hammer the same failing summarizer mid-run.
		compact: {
			enabled: priorCapped && !preTurnCompacted,
			intraRun: !compactSummaryBackedOff,
			priorCapped,
			...(priorCapped && effectiveActualTokens ? { knownContextTokens: effectiveActualTokens } : {}),
		},
		initialContextTokens: preTurnCompacted ? estimateTokens(prior) : deps.contextTokens,
		initialContextChars: priorChars,
		onProviderRequest: deps.keepaliveSnapshotRef
			? (snapshot) => {
					deps.keepaliveSnapshotRef!.current = {
						sessionId: handle.id,
						...snapshot,
						model: deps.modelRef.current,
						systemPrompt: syncLiveSystemPrompt(snapshot.systemPrompt),
					};
				}
			: undefined,
		signal: turnSignal,
		// Soft steering: a message typed mid-turn is queued (no abort) and folded
		// in HERE at the engine's next safe boundary, so the model answers it
		// without any tool work being thrown away. Draining clears the queue and
		// the dimmed "queued" strip. Hard interrupt (Esc) stays separate.
		drainPendingUserMessages: () => {
			if (deps.pendingRef.current.length === 0) {
				deps.setQueued([]);
				return [];
			}
			// Slash commands never go to the model (the model would "answer" the
			// command as prose, e.g. reply "Effort saved" instead of opening the
			// picker). Hand the engine only plain messages; command attempts stay
			// queued and the turn-end drain dispatches them through onSubmit.
			const toModel: string[] = [];
			const keep: string[] = [];
			for (const t of deps.pendingRef.current) {
				(deps.isCommandAttempt(t) ? keep : toModel).push(t);
			}
			deps.pendingRef.current = keep;
			deps.setQueued([...keep]);
			return toModel;
		},
		drainPendingSystemMessages: () => [
			...(deps.pendingSystemRef?.current.splice(0) ?? []),
		],
		steering: deps.steering ?? undefined,
		...(advisorRuntime ? { advisor: advisorRuntime.queryOption } : {}),
	});
	const spoken = new StreamingText();
	// Verification eligibility is sealed by successful write-family tool results,
	// never by attempted calls that permission/cancellation/tool failure may reject.
	const writeTracker = new SuccessfulWriteTracker();
	let engineFailed = false;
	// Track tool cards that the immediate-mode TUI has actually seen but has not
	// yet settled with a result. runQuery can throw after yielding a tool_call
	// (for example a disk-full persistence failure); without this backstop the
	// corresponding row stays live forever because no tool_result reaches the UI.
	const unsettledToolCalls = new Set<string>();
	// Buffer + flush at a bounded visual frame rate so streaming events don't starve React's
	// render scheduler. Without this, rapid setMessages calls from text deltas
	// block other state updates (queued input, permission prompts) for seconds.
	const msgBuf: EngineEvent[] = [];
	let flushTimer: ReturnType<typeof setTimeout> | null = null;
	let thinkingBurst = false;
	let pendingStreamChars = 0;
	let hasFlushedVisibleFrame = false;
	const skipLegacyTranscriptUpdates =
		Boolean(deps.onEngineEvent) && !deps.legacyTranscriptSetMessages;
	const flushNow = (): void => {
		flushTimer = null;
		if (msgBuf.length === 0) return;
		const batch = msgBuf.splice(0);
		pendingStreamChars = 0;
		thinkingBurst = false;
		if (process.env.SVELKA_DEBUG_NORENDER === "1") return;
		deps.setMessages((m) =>
			batch.reduce((acc, ev) => applyEngineEvent(acc, ev), m),
		);
	};
	const settleUnfinishedTools = (content: string): void => {
		for (const toolCallId of unsettledToolCalls) {
			const event: EngineEvent = {
				type: "tool_result",
				toolResult: { toolCallId, content, isError: true },
			};
			try { deps.onEngineEvent?.(event); } catch { /* teardown must continue */ }
			if (!skipLegacyTranscriptUpdates) {
				deps.setMessages((current) => applyEngineEvent(current, event));
			}
		}
		unsettledToolCalls.clear();
	};
	const letTuiRender = (): Promise<void> =>
		new Promise((resolve) => setTimeout(resolve, 16));
	let lastYieldMs = Date.now();
	try {
		let __noEventWorkCount = 0;
		for await (const ev of events) {
			if (ev.type === "error") engineFailed = true;
			if (process.env.SVELKA_DEBUG_NOEVENTWORK === "1") {
				if (++__noEventWorkCount % 1000 === 0) {
					const fs = require("node:fs") as typeof import("node:fs");
					fs.appendFileSync(
						"/tmp/nakata-spin.log",
						`${Date.now()} NOEVENTWORK seen=${__noEventWorkCount}\n`,
					);
				}
				continue;
			}
			if (ev.type === "tool_call" && ev.toolCall?.id) unsettledToolCalls.add(ev.toolCall.id);
			deps.onEngineEvent?.(ev);
			if (ev.type === "tool_result" && ev.toolResult?.toolCallId) unsettledToolCalls.delete(ev.toolResult.toolCallId);
			writeTracker.observe(ev);
			if (ev.type === "text" && ev.content) spoken.append(ev.content);
			if (
				ev.type === "usage" &&
				ev.contextTokens !== undefined &&
				ev.contextTokens > 0
			) {
				deps.setContextTokens(ev.contextTokens);
			}
			if (skipLegacyTranscriptUpdates) {
				if (ev.type === "error") {
					deps.setMessages((m) => [
						...m,
						{ kind: "system", text: `error: ${ev.error ?? "unknown"}` },
					]);
				} else if (ev.type === "done" && ev.completionMessage) {
					const completionMessage = ev.completionMessage;
					deps.setMessages((m) => [
						...m,
						{ kind: "system", text: completionMessage },
					]);
				}
				// Yield to the event loop at most once per 16ms so tight sync bursts
				// still process Esc/Abort stdin without sleeping 16ms per event.
				const now = Date.now();
				if (now - lastYieldMs >= 16) {
					lastYieldMs = now;
					await new Promise<void>((resolve) => setTimeout(resolve, 0));
				}
				continue;
			}
			coalescePendingEngineEvent(msgBuf, ev);
			pendingStreamChars += ev.content?.length ?? 0;
			if (shouldFlushFirstStreamFrame(hasFlushedVisibleFrame, ev)) {
				hasFlushedVisibleFrame = true;
				if (flushTimer) clearTimeout(flushTimer);
				flushNow();
				await letTuiRender();
				continue;
			}
			if (msgBuf.length >= 256 || pendingStreamChars >= 1_000_000) {
				if (flushTimer) clearTimeout(flushTimer);
				flushNow();
			}
			// Track whether this batch is thinking-only (text/tool reset it).
			if (
				ev.type === "text" ||
				ev.type === "tool_call" ||
				ev.type === "tool_result" ||
				ev.type === "done" ||
				ev.type === "error"
			) {
				thinkingBurst = false;
			}
			if (
				ev.type === "tool_call" ||
				ev.type === "tool_result" ||
				ev.type === "done" ||
				ev.type === "error"
			) {
				if (flushTimer) clearTimeout(flushTimer);
				flushNow();
				await letTuiRender();
				continue;
			}
			// Thinking is lightweight (collapsed single-line header, no markdown)
			// and the user needs to see it tick; 1500ms feels frozen. Solid uses
			// 48ms cadence anyway (fine-grained render). Ink path: 300ms for
			// thinking so the header updates fluidly; text stays at 1500ms to
			// protect RSS from the full-tree markdown reconciliation.
			const isSolid =
				(globalThis as { __SOLID_TRANSFORMED__?: boolean })
					.__SOLID_TRANSFORMED__ === true;
			const isThinking = ev.type === "thinking";
			const interval = isSolid
				? STREAM_RENDER_INTERVAL_MS_SOLID
				: isThinking
					? 300
					: STREAM_RENDER_INTERVAL_MS;
			if (!flushTimer) flushTimer = setTimeout(flushNow, interval);
			// Keep the flag for compatibility with the batch reset path; text and
			// thinking now share one renderer-safe cadence.
			if (ev.type === "thinking" && !thinkingBurst) thinkingBurst = true;
		}
		// Drain the final batch before leaving the try block.
		if (flushTimer) clearTimeout(flushTimer);
		flushNow();
		// A stream can end without a terminal error while a tool row is still
		// live (provider dropped the result, or the turn was cut short). Settle
		// those rows here, not only in the catch path, so no "live" card stays
		// pinned on screen forever after the turn ends.
		settleUnfinishedTools("Tool execution ended before a terminal result was received.");
		// Canvas (TUI form): long fenced outputs → ~/.svelka/artifacts + short card.
		if (!skipLegacyTranscriptUpdates) {
			deps.setMessages((m) => {
				try {
					const r = promoteArtifactsInMessages(m, {
						sessionId: handle.id,
						cwd: deps.ctx.cwd,
					});
					return r.created.length > 0 ? r.messages : m;
				} catch {
					return m;
				}
			});
		}
	} catch (err) {
		// A synchronous throw out of the stream (e.g. a disk-full persistence
		// error, or a user Esc-interrupt aborting the provider) must NOT crash
		// the TUI, surface it and keep the session alive.
		// Cancel the pending flush and DRAIN the buffer first, so the last ≤100ms
		// of streamed text lands in order ABOVE the interrupt/error line. Without
		// this the leftover timer fired flushNow AFTER the error card and shuffled
		// those events below it, corrupting the transcript order.
		if (flushTimer) clearTimeout(flushTimer);
		flushNow();
		const interrupted = turnAc.signal.aborted && !deps.runtime.signal.aborted;
		settleUnfinishedTools(interrupted
			? "Tool interrupted before a terminal result was received."
			: "Tool execution ended before a terminal result was received.");
		const isCreds = Boolean(
			err && (err as { isCredentialsError?: boolean }).isCredentialsError,
		);
		// Connection drop: model recap is useless (network is the problem).
		// Append offline digests of the last 2 closed sessions so the user
		// can /resume what was lost without re-reading the whole history.
		const dropCard =
			!interrupted && !isCreds && isConnectionDropError(err)
				? formatClosedSessionsCard(
						listClosedSessionDigests(deps.ctx.cwd, {
							excludeId: handle.id,
							limit: 2,
						}),
					)
				: null;
		deps.setMessages((m) => [
			...m,
			interrupted
				? { kind: "system", text: "⏹ Interrupted." }
				: {
						kind: "system",
						// A missing-key error is onboarding guidance, not a turn crash:
						// show it plainly, without the "Turn failed:" prefix.
						text: isCreds
							? (err as Error).message
							: `Turn failed: ${err instanceof Error ? err.message : String(err)}`,
					},
			...(dropCard ? [{ kind: "system" as const, text: dropCard }] : []),
		]);
		if (deps.sessionRef.current === handle) deps.refreshUsage();
		// A failed/aborted turn has no trustworthy response. Never carry its
		// auto-reply target into a later, unrelated user turn.
		clearPendingWireReplyTargets();
		return;
	} finally {
		// Keep the controller installed through optional post-turn verification.
		// The outer finally owns release, so busy=true always corresponds to an
		// abortable operation and Esc/Ctrl+C can still stop a hung verifier.
		void releaseTurnMemoryWithInk();
	}
	// Mutating turns are verified only when explicitly enabled. Regular
	// turns do not run the extra auditor or change the exit code.
	if (process.env.SVELKA_VERIFICATION_AGENT === "1" && writeTracker.didWrite) {
		try {
			const convo = (await readSessionAsync(
				handle.id,
				deps.ctx.cwd,
				undefined,
				2000,
			)) as ConversationMessage[];
			turnSignal.throwIfAborted();
			const verifyModel =
				process.env.SVELKA_VERIFICATION_MODEL ||
				defaultVerificationModel(deps.model) ||
				deps.model;
			const verdict = await runVerification(
				convo,
				deps.providerRef.current,
				verifyModel,
				{ actorModel: deps.model, signal: turnSignal },
			);
			if (verdict && deps.sessionRef.current === handle) {
				deps.setMessages((m) => [
					...m,
					{ kind: "system", text: formatVerdictCard(verdict) },
				]);
			}
		} catch {
			/* best-effort, verification must never break the turn */
		}
	}
	// Only refresh the token display if still on the same session.
	if (deps.sessionRef.current === handle) {
		deps.refreshUsage();
	}
	// Automatic wire reply: if this turn was triggered by an ask/delegate
	// message, send the produced answer back to the source. Nakata's
	// counterpart to the post_llm_call reply behavior in the wire plugin.
	// Best-effort: a failure never breaks the turn.
	if (engineFailed) { clearPendingWireReplyTargets(); return; }
	for (const replyTarget of takeWireReplyTargets()) {
		try {
			const session = getActiveWireSession();
			if (session?.id && replyTarget.correlationId && findOwnedRequest(replyTarget.correlationId, session.id)?.state === "answered") continue;
			const message = spoken.value().trim();
			if (!session?.id || !message) throw new Error("Missing identity or result for the Wire reply");
			const sent = await sendDurable({ from: session.id, to: replyTarget.to, replyTo: replyTarget.correlationId, message, msgType: "reply", relay: session.relay });
			if (sent.state !== "transport_delivered") throw new Error(`Wire reply ${sent.state}: ${sent.error ?? "not delivered"}`);
		} catch (error) {
			deps.setMessages((m) => [...m, { kind: "system", text: String(error) }]);
		}
	}
	if (deps.voiceOutRef.current) void deps.speakResponse(spoken.value());
	} finally {
		if (deps.turnAcRef.current === turnAc) deps.turnAcRef.current = null;
	}
}
