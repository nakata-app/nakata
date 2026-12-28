/**
 * Session lifecycle controller for TUI2: session switching, lease conflict
 * resolution, forking, external session import, fresh session reset, turn
 * branching (/tree), and compacted session installation.
 */

import { type compact, estimateTokens } from "../agent/compaction.ts";
import { isWorkStateEmpty, loadTaskState, saveWorkState } from "../agent/workstate.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { importExternalSession } from "../session/external-import.ts";
import {
	acquireSessionLease,
	readActiveSessionLease,
	releaseSessionLease,
} from "../session/live-lease.ts";
import { loadSessionMeta } from "../session/meta.ts";
import {
	appendMessage,
	createSession,
	forkSession,
	forkSessionAt,
	listSessions,
	readSession,
	readSessionWindow,
	resolveSessionPath,
	setSessionClosedAt,
} from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import { loadUsage } from "../session/usage.ts";
import { clearAllSchedules } from "../tasks/session-scheduler.ts";
import { copySessionTasks } from "../tasks/store.ts";
import { configureWireIdentityContext } from "../tools/wire.ts";
import type { ConversationMessage } from "../types/core.ts";
import { restoreCompletedCompactRow } from "./compact-transcript.ts";
import { applyDisplayMessage } from "./display-bridge.ts";
import { extractSessionSummary } from "./session-panel-model.ts";
import type { TuiRuntime } from "./shared/index.tsx";
import { persistedToDisplay } from "./shared/reducer.ts";
import type { SessionConflictView, SessionTabItem } from "./view.ts";
import { syncSessionTabs } from "./welcome-sessions.ts";

export interface SessionLifecycleDeps {
	runtime: TuiRuntime;
	turnState: TurnState;
	runTurnDeps: {
		sessionRef: { current: SessionHandle };
		contextTokens: number;
	};
	formatToolDiff?: (name: string, input: unknown) => string | undefined;
	closeOverlaysForConflict: () => void;
	setSessionConflict: (conflict: SessionConflictView | null) => void;
	getSessionConflict: () => SessionConflictView | null;
	setContextTokens: (tokens: number) => void;
	setUsageCodeChanges?: (codeChanges: { added: number; removed: number }) => void;
	getSessionTabsOpen: () => boolean;
	getSessionTabsCache: () => SessionTabItem[];
	setSessionTabsCache: (tabs: SessionTabItem[]) => void;
	setSessionTabsSessionId: (id: string) => void;
	resetViewStateForSessionSwap: () => void;
	requestRender: () => void;
}

export interface SessionLifecycleController {
	openSessionConflictPrompt: (
		match: { id: string; seq?: number; firstUserLine?: string },
		targetCwd: string,
		lease: { pid: number; tty?: string; startedAt: number },
	) => void;
	activateSession: (
		idArg: string,
		cwdOverride?: string,
		opts?: { silentNotFound?: boolean; force?: boolean },
	) => boolean;
	forkAndActivateSession: (sourceId: string, sourceCwd?: string) => boolean;
	resolveSessionConflict: (choice: "fork" | "attach" | "cancel") => void;
	activateExternalSession: (
		source: "claude" | "codex" | "hermes",
		selector?: string,
	) => boolean;
	startFreshSession: () => void;
	branchSession: (turn: number) => void;
	installCompactedSession: (
		messages: Awaited<ReturnType<typeof compact>>,
		truncated: boolean,
		compactRow: { id: string; startedAt: number },
	) => void;
	rolloverCompactedSession: (
		previous: SessionHandle,
		compacted: ConversationMessage[],
	) => SessionHandle;
}

/** Create the TUI2 session lifecycle controller. */
export function createSessionLifecycleController(
	deps: SessionLifecycleDeps,
): SessionLifecycleController {
	const { runtime, turnState, runTurnDeps, requestRender } = deps;

	/** Release the previous session lease (if moving), acquire the next one, and sync runtime/wire identity. */
	const installSessionHandle = (
		handle: SessionHandle,
		previousCwd: string,
		wireName: string | undefined,
	): void => {
		const previousId = runTurnDeps.sessionRef.current.id;
		if (previousId !== handle.id || previousCwd !== runtime.ctx.cwd) {
			clearAllSchedules();
			setSessionClosedAt(previousId, previousCwd, Date.now());
			releaseSessionLease(previousCwd, previousId);
		}
		setSessionClosedAt(handle.id, runtime.ctx.cwd, undefined);
		acquireSessionLease(runtime.ctx.cwd, handle.id);
		runtime.session = handle;
		runTurnDeps.sessionRef.current = handle;
		runtime.setShadowSession?.(handle.id);
		try {
			configureWireIdentityContext({ cwd: runtime.ctx.cwd, name: wireName });
		} catch (error) {
			turnState.apply({
				type: "system",
				content: `Wire name update failed: ${String(error)}`,
				isError: true,
			});
		}
	};

	const syncTabsIfOpen = (sessionId: string): void => {
		if (!deps.getSessionTabsOpen()) return;
		deps.setSessionTabsCache(
			syncSessionTabs(deps.getSessionTabsCache(), runtime.ctx.cwd, sessionId, { limit: 5 }),
		);
		deps.setSessionTabsSessionId(sessionId);
	};

	const openSessionConflictPrompt = (
		match: { id: string; seq?: number; firstUserLine?: string },
		targetCwd: string,
		lease: { pid: number; tty?: string; startedAt: number },
	): void => {
		const metaTitle = loadSessionMeta(targetCwd, match.id).title;
		const label = metaTitle || extractSessionSummary(match.firstUserLine) || match.id.slice(0, 8);
		deps.closeOverlaysForConflict();
		deps.setSessionConflict({
			id: match.id,
			cwd: targetCwd,
			seq: match.seq,
			label,
			holderPid: lease.pid,
			holderTty: lease.tty,
			holderStartedAt: lease.startedAt,
			selected: 0,
		});
		requestRender();
	};

	const activateSession = (
		idArg: string,
		cwdOverride?: string,
		opts?: { silentNotFound?: boolean; force?: boolean },
	): boolean => {
		const targetCwd = cwdOverride || runtime.ctx.cwd;
		const sessions = listSessions(targetCwd);
		const diskMatch = /^\d+$/.test(idArg)
			? sessions.find((session) => session.seq === Number.parseInt(idArg, 10))
			: sessions.find((session) => session.id === idArg || session.id.startsWith(idArg));
		const openTabMatch =
			!diskMatch && !cwdOverride
				? deps.getSessionTabsCache().find((tab) => tab.id === idArg)
				: undefined;
		const match = diskMatch ?? (openTabMatch ? { id: openTabMatch.id, seq: openTabMatch.seq } : undefined);
		if (!match) {
			if (!opts?.silentNotFound) {
				turnState.apply({
					type: "system",
					content: `No session matching "${idArg}".`,
					isError: true,
				});
				requestRender();
			}
			return false;
		}
		if (!opts?.force && match.id !== runTurnDeps.sessionRef.current.id) {
			const activeLease = readActiveSessionLease(targetCwd, match.id);
			if (activeLease) {
				openSessionConflictPrompt(match, targetCwd, activeLease);
				return true;
			}
		}
		const previousCwd = runtime.ctx.cwd;
		if (cwdOverride && cwdOverride !== runtime.ctx.cwd) {
			runtime.ctx.cwd = cwdOverride;
			deps.setSessionTabsCache([]);
			try {
				process.chdir(cwdOverride);
			} catch {
				/* keep logical cwd even if chdir fails */
			}
		}
		const handle = { id: match.id, path: resolveSessionPath(runtime.ctx.cwd, match.id) };
		installSessionHandle(handle, previousCwd, loadSessionMeta(runtime.ctx.cwd, handle.id).title);
		const maxTailRaw = Number.parseInt(process.env.SVELKA_RESUME_MAX_MESSAGES ?? "1200", 10);
		const maxTail = Number.isFinite(maxTailRaw) && maxTailRaw > 0 ? maxTailRaw : 1200;
		const prior = readSession(handle.id, runtime.ctx.cwd, undefined, maxTail);
		turnState.clear();
		deps.resetViewStateForSessionSwap();
		if (prior.length > 0) {
			turnState.apply({
				type: "system",
				content: `Resumed session ${match.seq != null ? `#${match.seq} · ` : ""}${match.id.slice(0, 8)}`,
				isError: false,
			});
			for (const message of persistedToDisplay(prior, 2000, deps.formatToolDiff)) {
				applyDisplayMessage(turnState, message);
			}
		}
		const usage = loadUsage(runtime.ctx.cwd, handle.id);
		deps.setContextTokens(usage.context);
		deps.setUsageCodeChanges?.(usage.codeChanges);
		runTurnDeps.contextTokens = usage.context;
		syncTabsIfOpen(handle.id);
		requestRender();
		return true;
	};

	const forkAndActivateSession = (sourceId: string, sourceCwd = runtime.ctx.cwd): boolean => {
		try {
			const forked = forkSession(sourceId, sourceCwd);
			copySessionTasks(
				{ cwd: sourceCwd, sessionId: sourceId },
				{ cwd: sourceCwd, sessionId: forked.id },
			);
			const ok = activateSession(forked.id, sourceCwd, { force: true });
			if (ok) {
				turnState.apply({
					type: "system",
					content: `Forked independent copy ${forked.id.slice(0, 8)} from session ${sourceId.slice(0, 8)}.`,
					isError: false,
				});
				requestRender();
			}
			return ok;
		} catch (error) {
			turnState.apply({
				type: "system",
				content: `Could not fork session: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			});
			requestRender();
			return false;
		}
	};

	const resolveSessionConflict = (choice: "fork" | "attach" | "cancel"): void => {
		const conflict = deps.getSessionConflict();
		deps.setSessionConflict(null);
		if (!conflict || choice === "cancel") {
			requestRender();
			return;
		}
		if (choice === "fork") {
			forkAndActivateSession(conflict.id, conflict.cwd);
			return;
		}
		activateSession(conflict.id, conflict.cwd, { force: true });
	};

	const activateExternalSession = (
		source: "claude" | "codex" | "hermes",
		selector?: string,
	): boolean => {
		try {
			const imported = importExternalSession(source, runtime.ctx.cwd, selector);
			installSessionHandle(
				imported.handle,
				runtime.ctx.cwd,
				loadSessionMeta(runtime.ctx.cwd, imported.handle.id).title,
			);
			turnState.clear();
			turnState.apply({
				type: "system",
				content: `Imported ${source} session ${imported.session.id.slice(0, 12)} (${imported.session.messages.length} messages).`,
				isError: false,
			});
			for (const message of persistedToDisplay(readSession(imported.handle.id, runtime.ctx.cwd), 2000, deps.formatToolDiff)) {
				applyDisplayMessage(turnState, message);
			}
			requestRender();
			return true;
		} catch (error) {
			turnState.apply({
				type: "system",
				content: `Could not import ${source} session: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			});
			requestRender();
			return false;
		}
	};

	const startFreshSession = (): void => {
		const fresh = createSession(runtime.ctx.cwd);
		installSessionHandle(fresh, runtime.ctx.cwd, undefined);
		deps.setContextTokens(0);
		deps.setUsageCodeChanges?.({ added: 0, removed: 0 });
		runTurnDeps.contextTokens = 0;
		turnState.clear();
		deps.resetViewStateForSessionSwap();
		syncTabsIfOpen(fresh.id);
		requestRender();
	};

	const branchSession = (turn: number): void => {
		const window = readSessionWindow(
			runTurnDeps.sessionRef.current.id,
			runtime.ctx.cwd,
			undefined,
			5000,
		);
		if (window.truncated) {
			turnState.apply({
				type: "system",
				content: "Session is too large for a safe /tree scan. Run /compact first.",
				isError: true,
			});
			requestRender();
			return;
		}
		const turns = window.messages.flatMap((message, index) =>
			message.type === "user" ? [{ index, text: message.content.replace(/\s+/g, " ").trim() }] : [],
		);
		if (!Number.isInteger(turn) || turn < 1 || turn > turns.length) {
			const body = turns.length
				? turns.map((item, index) => `  ${index + 1}. ${item.text || "(empty)"}`).join("\n")
				: "No user turns to branch from.";
			turnState.apply({ type: "system", content: body, isError: false });
			requestRender();
			return;
		}
		try {
			const branch = forkSessionAt(
				runTurnDeps.sessionRef.current.id,
				turns[turn - 1]!.index,
				runtime.ctx.cwd,
			);
			activateSession(branch.id);
		} catch (error) {
			turnState.apply({
				type: "system",
				content: `Could not create session branch: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			});
			requestRender();
		}
	};

	const rolloverCompactedSession = (
		previous: SessionHandle,
		compacted: ConversationMessage[],
	): SessionHandle => {
		const fresh = createSession(runtime.ctx.cwd);
		installSessionHandle(fresh, runtime.ctx.cwd, loadSessionMeta(runtime.ctx.cwd, previous.id).title);
		copySessionTasks(
			{ cwd: runtime.ctx.cwd, sessionId: previous.id },
			{ cwd: runtime.ctx.cwd, sessionId: fresh.id },
		);
		try {
			const prevState = loadTaskState(runtime.ctx.cwd, previous.id);
			if (!isWorkStateEmpty(prevState)) {
				saveWorkState(runtime.ctx.cwd, prevState, fresh.id);
			}
		} catch {
			/* best-effort workstate carry-over */
		}
		for (const message of compacted) appendMessage(fresh, message);
		const tokens = estimateTokens(compacted);
		deps.setContextTokens(tokens);
		runTurnDeps.contextTokens = tokens;
		syncTabsIfOpen(fresh.id);
		requestRender();
		return fresh;
	};

	const installCompactedSession = (
		messages: Awaited<ReturnType<typeof compact>>,
		truncated: boolean,
		compactRow: { id: string; startedAt: number },
	): void => {
		const previousId = runTurnDeps.sessionRef.current.id;
		const fresh = createSession(runtime.ctx.cwd);
		installSessionHandle(fresh, runtime.ctx.cwd, undefined);
		copySessionTasks(
			{ cwd: runtime.ctx.cwd, sessionId: previousId },
			{ cwd: runtime.ctx.cwd, sessionId: fresh.id },
		);
		for (const message of messages) appendMessage(fresh, message);
		const tokens = estimateTokens(messages);
		deps.setContextTokens(tokens);
		runTurnDeps.contextTokens = tokens;
		turnState.clear({ preserveSessionDiff: true });
		const summary = messages.find(
			(message) => message.type === "system" && message.content.includes("[Earlier conversation summary]"),
		)?.content;
		const compactSummary = summary
			? summary.replace(/^\[Earlier conversation summary\]\s*/i, "").trim()
			: truncated
				? "Recent context compacted; older history remains archived in the prior session."
				: "Context compacted.";
		restoreCompletedCompactRow(turnState, {
			...compactRow,
			content: compactSummary,
		});
		for (const message of persistedToDisplay(messages, 2000, deps.formatToolDiff)) {
			applyDisplayMessage(turnState, message);
		}
		requestRender();
	};

	return {
		openSessionConflictPrompt,
		activateSession,
		forkAndActivateSession,
		resolveSessionConflict,
		activateExternalSession,
		startFreshSession,
		branchSession,
		installCompactedSession,
		rolloverCompactedSession,
	};
}
