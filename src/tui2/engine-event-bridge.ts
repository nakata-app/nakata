// EngineEvent -> TurnState / ToolOverlay / Zeus progress / LoRA bridge
// extracted from src/tui2/entry.ts's `runTurnDeps.onEngineEvent`.

import type { EngineEvent } from "../agent/engine.ts";
import type { ZeusProgressEvent } from "../director/zeus.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import type { LoraResult } from "../voice/lora.ts";
import { engineEventToTurnEvent } from "./adapter.ts";
import { mcpZeusCallInfo } from "./mcp-zeus.ts";
import { toolPreview } from "./shared/reducer.ts";
import type { ToolOverlayController } from "./tool-overlay.ts";

export interface LoraPendingTurn {
	spoken: string;
	error: string | null;
	resolve: (result: LoraResult) => void;
}

export interface TurnClosedFacts {
	outcome?: string;
	input: number;
	output: number;
}

export interface EngineEventBridgeDeps {
	getLoraPending: () => LoraPendingTurn | null;
	toolOverlayCtl: Pick<
		ToolOverlayController,
		"upsertTool" | "appendOutput" | "finishTool" | "scheduleClear"
	>;
	emitZeusProgress: (ev: ZeusProgressEvent) => void;
	invalidateAutocompleteCache: () => void;
	turnState: Pick<TurnState, "apply">;
	runningToolIds: Set<string>;
	armCacheKeepalive: () => void;
	formatToolDiff?: (toolName: string, input: unknown) => string | undefined;
	suppressedEngineSystems: Map<string, number>;
	setTurnClosed: (facts: TurnClosedFacts | null) => void;
	setTurnErrored: (errored: boolean) => void;
	setCompletionVerdict: (verdict: string) => void;
	requestRender: () => void;
}

/**
 * Create the TUI engine-event handler bound to the live overlay, turn state,
 * MCP-Zeus progress bridge, and completion verdict / LoRA accumulators.
 */
export function createEngineEventHandler(
	deps: EngineEventBridgeDeps,
): (ev: EngineEvent) => void {
	const mcpZeusCalls = new Map<
		string,
		{ index: number; workerType: string; task: string; startedAt: number }
	>();
	let nextMcpZeusCallIndex = 0;

	return (ev: EngineEvent): void => {
		const loraPending = deps.getLoraPending();
		if (loraPending) {
			if (ev.type === "text") loraPending.spoken += ev.content;
			if (ev.type === "tool_call") loraPending.spoken = "";
			if (ev.type === "error") {
				loraPending.error = ev.error || "Nakata could not complete the task.";
			}
		}

		// Live tool-execution overlay: track the tool lifecycle independently
		// of the transcript rows (the overlay needs preview + streaming output
		// even when the transcript tool card is collapsed).
		switch (ev.type) {
			case "turn_done":
				deps.turnState.apply({ type: "finish", messageBoundary: true });
				deps.requestRender();
				break;
			case "tool_call": {
				const tc = ev.toolCall;
				if (tc) {
					deps.toolOverlayCtl.upsertTool(tc.id, tc.name, toolPreview(tc.name, tc.input));
					const info = mcpZeusCallInfo(tc.name, tc.input);
					if (info) {
						const startedAt = Date.now();
						const call = {
							index: nextMcpZeusCallIndex++,
							workerType: info.workerType,
							task: info.task,
							startedAt,
						};
						mcpZeusCalls.set(tc.id, call);
						deps.emitZeusProgress({
							phase: "start",
							index: call.index,
							total: 1,
							workerType: call.workerType,
							task: call.task,
							activity: info.activity,
							startedAt: call.startedAt,
							source: "mcp-zeus",
						});
					}
					deps.requestRender();
				}
				break;
			}
			case "tool_output": {
				if (ev.toolOutput) {
					deps.toolOverlayCtl.appendOutput(ev.toolOutput.toolCallId, ev.toolOutput.chunk);
					deps.requestRender();
				}
				break;
			}
			case "tool_result": {
				deps.invalidateAutocompleteCache();
				if (ev.toolResult) {
					deps.toolOverlayCtl.finishTool(
						ev.toolResult.toolCallId,
						Boolean(ev.toolResult.isError),
					);
					const call = mcpZeusCalls.get(ev.toolResult.toolCallId);
					if (call) {
						mcpZeusCalls.delete(ev.toolResult.toolCallId);
						deps.emitZeusProgress({
							phase: ev.toolResult.isError ? "error" : "done",
							index: call.index,
							total: 1,
							workerType: call.workerType,
							task: call.task,
							startedAt: call.startedAt,
							source: "mcp-zeus",
						});
					}
					deps.requestRender();
				}
				break;
			}
			case "thinking": {
				if (ev.content) deps.requestRender();
				break;
			}
			case "text":
				break;
			case "done":
				// A done event supersedes any earlier retried/fallback error so a turn
				// that completed successfully is never mislabelled as failed.
				deps.setTurnErrored(false);
				deps.setTurnClosed({
					outcome: ev.outcome,
					input: ev.usage?.input ?? 0,
					output: ev.usage?.output ?? 0,
				});
				break;
			case "error": {
				deps.setTurnErrored(true);
				deps.toolOverlayCtl.scheduleClear(deps.requestRender);
				break;
			}
			default:
				break;
		}

		// Completion gate verdicts are multi-line evidence text; route them as
		// a compact status badge rather than flooding the transcript.
		if (ev.type === "done") {
			if (ev.completionEvidence) {
				deps.setCompletionVerdict("");
			} else if (ev.completionMessage) {
				const oneLine = ev.completionMessage
					.replace(/\r/g, "")
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean)
					.join(" · ");
				deps.setCompletionVerdict(oneLine.slice(0, 160));
				deps.requestRender();
				deps.suppressedEngineSystems.set(
					ev.completionMessage,
					(deps.suppressedEngineSystems.get(ev.completionMessage) ?? 0) + 1,
				);
			} else {
				deps.setCompletionVerdict("");
			}
			deps.turnState.apply({ type: "finish" });
			deps.requestRender();
			return;
		}

		const turn = engineEventToTurnEvent(ev);
		if (turn) {
			if (turn.type === "tool_start") {
				deps.runningToolIds.add(turn.id);
				deps.armCacheKeepalive();
			} else if (turn.type === "tool_finish") {
				deps.runningToolIds.delete(turn.id);
			} else if (turn.type === "finish") {
				deps.runningToolIds.clear();
			}
			if (
				deps.formatToolDiff &&
				ev.type === "tool_call" &&
				ev.toolCall &&
				turn.type === "tool_start"
			) {
				turn.diff = deps.formatToolDiff(ev.toolCall.name, ev.toolCall.input) ?? turn.diff;
			}
			if (turn.type === "system") {
				deps.suppressedEngineSystems.set(
					turn.content,
					(deps.suppressedEngineSystems.get(turn.content) ?? 0) + 1,
				);
				if (deps.suppressedEngineSystems.size > 64) {
					const oldest = deps.suppressedEngineSystems.keys().next().value;
					if (oldest !== undefined) deps.suppressedEngineSystems.delete(oldest);
				}
			}
			deps.turnState.apply(turn);
			deps.requestRender();
		}
	};
}
