// Session-level interactive TUI operations extracted from src/tui2/entry.ts:
// swarm inspector navigation/opening, insights panel snapshot + background
// refresh, manual /compact, and /recap (live summary & offline closed digest).

import { compact } from "../agent/compaction.ts";
import { loadTaskState, saveWorkState } from "../agent/workstate.ts";
import {
	type InspectableSession,
	listInspectableSessions,
	sessionDetail,
	sessionWorkerLabel,
} from "../director/session-list.ts";
import type { PermissionMode } from "../permission/types.ts";
import { detectProviderType } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { buildAwaySummary, formatRecapCard } from "../recap/recap.ts";
import {
	formatClosedSessionsCard,
	listClosedSessionDigests,
} from "../session/closed-digest.ts";
import { readSession, readSessionWindow, resolveSessionPath } from "../session/store.ts";
import { loadPreviousSummary, saveSavedRecap } from "../session/summary.ts";
import { SVELKA_VERSION } from "../version.ts";
import { buildInsightsSnapshot, refreshInsightsActivity } from "./insights-snapshot.ts";
import { clearPreTurnCompactBackoff } from "./shared/run-turn.ts";
import {
	mainView,
	type SwarmViewKind,
	swarmFrame,
	type ViewFrame,
	workerFrame,
} from "./swarm-nav.ts";
import type { InsightsPanelView, InsightsTab } from "./view.ts";
import type { FleetGroupView } from "./view-state.ts";

export interface SwarmInspectorNavState {
	stack: ViewFrame[];
	selected: number;
	scroll: number;
	confirmCancel: string | null;
	savedScroll: number;
}

export interface SessionOpsTurnState {
	apply(event: {
		type: "tool_start";
		id: string;
		name: string;
		preview: string;
	} | {
		type: "tool_finish";
		id: string;
		content: string;
		isError: boolean;
	} | {
		type: "system";
		content: string;
		isError: boolean;
	}): void;
	removeSystemRows?(prefix: string): number;
}

export interface SessionOpsControllerDeps {
	getCwd: () => string;
	getSessionId: () => string;
	getModel: () => string;
	getProvider: () => LLMProvider;
	getPermissionMode: () => PermissionMode;
	getToolCount: () => number;
	getCommandCount: () => number;
	getMcpConnectedNames: () => string[];
	getMcpDeferredNames: () => string[];
	getFleetGroups: () => readonly FleetGroupView[];
	getFleetFocus: () => number | null;
	getTranscriptScroll: () => number;
	setTranscriptScroll: (next: number) => void;
	getSwarmInspector: () => SwarmInspectorNavState | null;
	setSwarmInspector: (next: SwarmInspectorNavState | null) => void;
	getInsightsPanel: () => InsightsPanelView | null;
	setInsightsPanel: (next: InsightsPanelView | null) => void;
	isBusy: () => boolean;
	setBusy: (value: boolean) => void;
	setTurnStartMs: (ms: number) => void;
	turnState: SessionOpsTurnState;
	installCompactedSession: (
		compacted: Awaited<ReturnType<typeof compact>>,
		priorTruncated: boolean,
		tool: { id: string; startedAt: number },
	) => void;
	onCompactSettled?: () => void;
	requestRender: () => void;
}

const COMPACT_SLASH_RE = /^\/compact(?:\s|$)/i;

/** True when `text` invokes `/compact` (with or without trailing args/whitespace). */
export function isCompactCommand(text: string): boolean {
	return COMPACT_SLASH_RE.test(text.trim());
}

/**
 * Queue `/compact` once on `pending` while a turn is active so it executes
 * automatically on turn end without aborting in-flight tools or duplicating.
 */
export function queueCompactWhileBusy(
	pending: string[],
	text: string,
): { status: "queued" | "already-queued"; message: string } {
	if (pending.some((item) => isCompactCommand(item))) {
		return {
			status: "already-queued",
			message: "/compact is already queued for after the current turn.",
		};
	}
	pending.push(text.trim());
	return {
		status: "queued",
		message:
			"Turn still running — /compact queued and will run automatically when this turn finishes.",
	};
}

export function createSessionOpsController(deps: SessionOpsControllerDeps) {
	const closeSwarmInspector = (): void => {
		const current = deps.getSwarmInspector();
		if (!current) return;
		// Exact restore: the parent transcript offset/follow/selection was
		// never mutated while the inspector owned the viewport.
		deps.setTranscriptScroll(current.savedScroll);
		deps.setSwarmInspector(null);
	};

	const openSwarmWorkerView = (session: InspectableSession, workerIdx?: number): void => {
		const viewKind = session.kind as SwarmViewKind;
		const detail = sessionDetail(session.kind, session.id, deps.getCwd(), deps.getSessionId());
		const targetWorker = detail?.workers.length
			? workerIdx !== undefined
				? detail.workers.find((w) => w.index === workerIdx) ?? detail.workers[0]
				: detail.workers[0]
			: undefined;
		const stack: ViewFrame[] = [
			mainView(),
			swarmFrame(session.id, viewKind, session.label),
		];
		let selected = 0;
		if (detail && targetWorker) {
			stack.push(
				workerFrame(
					detail.id,
					targetWorker.index,
					sessionWorkerLabel(detail.kind, targetWorker.type, targetWorker.index),
				),
			);
			selected = Math.max(0, detail.workers.indexOf(targetWorker));
		}
		deps.setSwarmInspector({
			stack,
			selected,
			scroll: 0,
			confirmCancel: null,
			savedScroll: deps.getTranscriptScroll(),
		});
	};

	const openSwarmInspector = (opts?: { preferActive?: boolean }): void => {
		const sessions = listInspectableSessions(deps.getCwd(), deps.getSessionId());
		const fleetFocus = deps.getFleetFocus();
		if (opts?.preferActive && fleetFocus !== null) {
			const group = deps.getFleetGroups().find((g) => g.workers.some((w) => w.index === fleetFocus));
			const session =
				(group?.sessionId ? sessions.find((s) => s.id === group.sessionId) : undefined) ??
				sessions.find((s) => s.status === "running" && group?.source && s.kind === group.source) ??
				sessions.find((s) => s.status === "running");
			if (session) {
				openSwarmWorkerView(session, fleetFocus);
				deps.requestRender();
				return;
			}
		}
		if (opts?.preferActive) {
			const running = sessions.filter((s) => s.status === "running");
			if (running.length === 1) {
				const only = running[0]!;
				deps.setSwarmInspector({
					stack: [mainView(), swarmFrame(only.id, only.kind as SwarmViewKind, only.label)],
					selected: 0,
					scroll: 0,
					confirmCancel: null,
					savedScroll: deps.getTranscriptScroll(),
				});
				deps.requestRender();
				return;
			}
		}
		deps.setSwarmInspector({
			stack: [mainView()],
			selected: 0,
			scroll: 0,
			confirmCancel: null,
			savedScroll: deps.getTranscriptScroll(),
		});
		deps.requestRender();
	};

	const openInsights = (tab: InsightsTab): void => {
		const model = deps.getModel();
		const { view } = buildInsightsSnapshot({
			sessionId: deps.getSessionId(),
			cwd: deps.getCwd(),
			model,
			provider: detectProviderType(model),
			permissionMode: deps.getPermissionMode(),
			version: SVELKA_VERSION,
			toolCount: deps.getToolCount(),
			commandCount: deps.getCommandCount(),
			mcpConnectedNames: deps.getMcpConnectedNames(),
			mcpDeferredNames: deps.getMcpDeferredNames(),
			tab,
			fast: true,
		});
		deps.setInsightsPanel(view);
		deps.requestRender();
		void refreshInsightsActivity()
			.then((refreshed) => {
				const current = deps.getInsightsPanel();
				if (current !== view) return;
				current.activity = refreshed.activity;
				current.recentCost = refreshed.recentCost;
				deps.requestRender();
			})
			.catch(() => {
				/* best-effort background refresh */
			});
	};

	const runManualCompact = (): void => {
		if (deps.isBusy()) return;
		const startedAt = Date.now();
		const id = `compact-${startedAt}`;
		deps.setBusy(true);
		deps.setTurnStartMs(Date.now());
		deps.turnState.apply({ type: "tool_start", id, name: "Compact", preview: "Compressing…" });
		deps.requestRender();
		void (async () => {
			try {
				const cwd = deps.getCwd();
				const owner = deps.getSessionId();
				const window = readSessionWindow(
					owner,
					cwd,
					undefined,
					1200,
				);
				if (window.messages.length === 0) {
					deps.turnState.apply({
						type: "tool_finish",
						id,
						content: "Nothing to compact yet.",
						isError: false,
					});
					return;
				}
				const compacted = await compact(
					window.messages,
					deps.getProvider(),
					deps.getModel(),
					{
						keepRecent: 6,
						workState: loadTaskState(cwd, owner),
						onWorkStateUpdate: (update) => {
							try {
								saveWorkState(cwd, update, owner);
							} catch {
								/* best-effort; the compacted session is already installed */
							}
						},
					},
				);
				deps.installCompactedSession(compacted, window.truncated, { id, startedAt });
				clearPreTurnCompactBackoff(cwd, owner);
			} catch (error) {
				deps.turnState.apply({
					type: "tool_finish",
					id,
					content: error instanceof Error ? error.message : String(error),
					isError: true,
				});
			} finally {
				deps.setBusy(false);
				deps.requestRender();
				deps.onCompactSettled?.();
			}
		})();
	};

	const runRecap = (args: string[]): void => {
		if (deps.isBusy()) return;
		const sub = (args[0] ?? "").toLowerCase();
		const cwd = deps.getCwd();
		if (sub === "closed" || sub === "last" || sub === "sessions") {
			deps.turnState.apply({
				type: "system",
				content: formatClosedSessionsCard(
					listClosedSessionDigests(cwd, {
						excludeId: deps.getSessionId(),
						limit: 5,
					}),
					"Last closed sessions (offline digest):",
				),
				isError: false,
			});
			deps.requestRender();
			return;
		}
		const rawArg = args.join(" ").trim();
		const focus =
			rawArg && sub !== "now" && sub !== "current" && sub !== "detailed"
				? rawArg
				: undefined;
		const id = `recap-${Date.now()}`;
		deps.setBusy(true);
		deps.setTurnStartMs(Date.now());
		deps.turnState.apply({
			type: "tool_start",
			id,
			name: "Recap",
			preview: focus ? `Summarising (${focus})…` : "Summarising session…",
		});
		deps.requestRender();
		void (async () => {
			try {
				const sessionId = deps.getSessionId();
				const sessionPath = resolveSessionPath(cwd, sessionId);
				const previousSummary = loadPreviousSummary(sessionPath);
				const messages = readSession(sessionId, cwd, undefined, 200);
				if (messages.length === 0 && !previousSummary.trim()) {
					deps.turnState.apply({
						type: "tool_finish",
						id,
						content: "Nothing to recap yet.",
						isError: false,
					});
					return;
				}
				const recap = await buildAwaySummary(
					messages,
					deps.getProvider(),
					process.env.SVELKA_RECAP_MODEL || deps.getModel(),
					{ focus, previousSummary },
				);
				if (!recap) {
					deps.turnState.apply({
						type: "tool_finish",
						id,
						content: "Recap unavailable.",
						isError: true,
					});
					return;
				}
				saveSavedRecap(sessionPath, recap.summary);
				deps.turnState.apply({
					type: "tool_finish",
					id,
					content: `Summarised ${recap.messageCount} message${recap.messageCount === 1 ? "" : "s"}.`,
					isError: false,
				});
				deps.turnState.removeSystemRows?.("※ recap:");
				deps.turnState.apply({
					type: "system",
					content: formatRecapCard(recap),
					isError: false,
				});
			} catch (error) {
				deps.turnState.apply({
					type: "tool_finish",
					id,
					content: error instanceof Error ? error.message : String(error),
					isError: true,
				});
			} finally {
				deps.setBusy(false);
				deps.requestRender();
				deps.onCompactSettled?.();
			}
		})();
	};

	return {
		closeSwarmInspector,
		openSwarmWorkerView,
		openSwarmInspector,
		openInsights,
		runManualCompact,
		runRecap,
	};
}
