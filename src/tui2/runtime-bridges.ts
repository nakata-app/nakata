// Interactive TUI2 runtime bridges extracted from src/tui2/entry.ts:
//   - ToolContext askUser / suggestions wiring
//   - DisplayMessage system-diff bridge (with LoRA interruption & suppression)
//   - Fleet/Zeus progress batcher & transcript sealer
//   - PromptCacheKeepalive session-window bridge
//   - Shared session-list with metadata titles helper

import { PromptCacheKeepalive } from "../agent/cache-keepalive.ts";
import type { ZeusProgressEvent } from "../director/zeus.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { loadSessionMeta } from "../session/meta.ts";
import { listSessions, readSession } from "../session/store.ts";
import type { ToolContext } from "../tools/types.ts";
import type { ConversationMessage, ToolDefinition } from "../types/core.ts";
import { boundDisplayMessage } from "./display-bridge.ts";
import type { LoraPendingTurn } from "./engine-event-bridge.ts";
import type { createFleetStore } from "./fleet-store.ts";
import { createProgressEventBatcher } from "./shared/progress-batcher.ts";
import type { DisplayMessage, QuestionPrompt } from "./shared/types.ts";
import type { SessionPanelView } from "./view.ts";

export function wireInteractiveQuestionTools(
	ctx: Pick<ToolContext, "askUser" | "suggestions">,
	deps: {
		openQuestion: (prompt: QuestionPrompt) => void;
		pushPendingPrompt: (prompt: string) => void;
	},
): void {
	// AskUserQuestion reads the interactive capability from ToolContext.
	ctx.askUser = (q) =>
		new Promise<string[]>((resolve) => {
			deps.openQuestion({
				question: q.question,
				header: q.header,
				options: q.options,
				multiSelect: q.multiSelect ?? false,
				resolve,
			});
		});

	// Suggestions: present clickable follow-up suggestions. Selected prompt is
	// queued as the next user message via pushPendingPrompt.
	ctx.suggestions = (options) =>
		new Promise<{ selected: string; injected: boolean }>((resolve) => {
			deps.openQuestion({
				question: "Suggested follow-ups:",
				options: options.followups.map((f) => ({
					label: f.label,
					description: f.prompt.length > 60 ? `${f.prompt.slice(0, 57)}...` : f.prompt,
				})),
				multiSelect: false,
				allowFreeText: false,
				skipReview: true,
				resolve: (labels) => {
					if (labels.length === 0) {
						resolve({ selected: "", injected: false });
						return;
					}
					const chosen = options.followups.find((f) => f.label === labels[0]);
					if (chosen) {
						deps.pushPendingPrompt(chosen.prompt);
						resolve({ selected: chosen.prompt, injected: true });
					} else {
						resolve({ selected: labels[0], injected: false });
					}
				},
			});
		});
}

export function createSystemMessageBridge(deps: {
	getLoraPending: () => LoraPendingTurn | null;
	suppressedEngineSystems: Map<string, number>;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
}): (updater: (messages: DisplayMessage[]) => DisplayMessage[]) => void {
	let bridgeMessages: DisplayMessage[] = [];
	return (updater) => {
		const previousSystemCounts = new Map<string, number>();
		for (const message of bridgeMessages) {
			if (message.kind !== "system") continue;
			previousSystemCounts.set(message.text, (previousSystemCounts.get(message.text) ?? 0) + 1);
		}
		const next = updater(bridgeMessages);
		for (const message of next) {
			if (message.kind !== "system") continue;
			const oldCount = previousSystemCounts.get(message.text) ?? 0;
			if (oldCount > 0) {
				previousSystemCounts.set(message.text, oldCount - 1);
				continue;
			}
			const loraPending = deps.getLoraPending();
			if (loraPending && /Interrupted|Turn failed:/.test(message.text)) {
				loraPending.error = "Nakata was interrupted or failed. Check the session.";
			}
			const suppressed = deps.suppressedEngineSystems.get(message.text) ?? 0;
			if (suppressed > 0) {
				if (suppressed === 1) deps.suppressedEngineSystems.delete(message.text);
				else deps.suppressedEngineSystems.set(message.text, suppressed - 1);
				continue;
			}
			deps.turnState.apply({ type: "system", content: message.text, isError: false });
			deps.requestRender();
		}
		bridgeMessages = next.slice(-64).map(boundDisplayMessage);
	};
}

export function createFleetProgressBridge(deps: {
	fleetStore: ReturnType<typeof createFleetStore>;
	isInspectorOpen: () => boolean;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
	batchMs?: number;
}): {
	push: (ev: ZeusProgressEvent) => void;
	dispose: () => void;
} {
	const batcher = createProgressEventBatcher<ZeusProgressEvent>(deps.batchMs ?? 120, (batch) => {
		for (const ev of batch) deps.fleetStore.applyEvent(ev);
		// A finished batch's live card is dropped by the store; seal its final
		// state into the transcript first (✓/✗ per worker + summary) so the
		// pretty card leaves a permanent, scrollable record instead of vanishing.
		// An open inspector also repaints on every batch (live worker rows).
		if (deps.fleetStore.flush() || deps.isInspectorOpen()) {
			let sealed = "";
			for (const src of deps.fleetStore.consumeSealedSources()) {
				const text = deps.fleetStore.sealedText(src);
				if (text) sealed += `${sealed ? "\n" : ""}${text}`;
			}
			if (sealed) deps.turnState.apply({ type: "system", content: sealed, isError: false });
			deps.requestRender();
		}
	});
	return {
		push: (ev) => batcher.push(ev, ev.phase === "done" || ev.phase === "error"),
		dispose: () => batcher.dispose(true),
	};
}

export function createPromptCacheKeepaliveBridge(deps: {
	getProvider: () => LLMProvider;
	getModel: () => string;
	getSystemPrompt: () => string;
	getTools: () => ToolDefinition[];
	getSessionId: () => string | undefined;
	getCwd: () => string;
	getReasoningEffort?: () => import("../types/core.ts").CompletionRequest["reasoningEffort"];
	getSnapshot?: () =>
		| {
				model: string;
				systemPrompt: string;
				messages: ConversationMessage[];
				tools: ToolDefinition[];
				reasoningEffort?: import("../types/core.ts").CompletionRequest["reasoningEffort"];
		  }
		| undefined;
	isBusy: () => boolean;
	isToolRunning: () => boolean;
}): PromptCacheKeepalive {
	return new PromptCacheKeepalive({
		getProvider: deps.getProvider,
		getModel: deps.getModel,
		getSystemPrompt: deps.getSystemPrompt,
		getTools: deps.getTools,
		getCacheSessionId: deps.getSessionId,
		getReasoningEffort: deps.getReasoningEffort,
		getSnapshot: deps.getSnapshot,
		getMessages: () => {
			const id = deps.getSessionId();
			if (!id) return [];
			try {
				return readSession(id, deps.getCwd());
			} catch {
				return [];
			}
		},
		isBusy: deps.isBusy,
		isToolRunning: deps.isToolRunning,
	});
}

export function listSessionsWithTitles(cwd: string): SessionPanelView["sessions"] {
	return listSessions(cwd, undefined, { includeFirstUserLine: false }).map((s) => ({
		...s,
		title: loadSessionMeta(cwd, s.id).title,
	})) as SessionPanelView["sessions"];
}
