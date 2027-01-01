// TUI2 immediate-mode render loop, frame writer, animation ticker, welcome
// session cache, and session-tab sync controller extracted from
// src/tui2/entry.ts. Fixes initial recentSessionsAt timestamping (preventing
// a redundant disk scan on frame 2 of boot) and removes dead autocomplete vars.

import { detectUltrathink } from "../agent/ultrathink.ts";
import { createFrameWriter } from "../interactive-core/frame-writer.ts";
import { createRenderScheduler } from "../interactive-core/render-scheduler.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { hasLiveSchedule, scheduleRefreshIntervalMs } from "../tasks/schedule-badge.ts";
import { listBackground } from "../tools/bg-process.ts";
import type { ComposerAutocomplete } from "./composer-autocomplete.ts";
import type { InputState } from "./input-state.ts";
import type { MouseDragState, TranscriptRows } from "./mouse-handler.ts";
import { contentSpanToScreen } from "./mouse-selection.ts";
import type { TuiOverlayStore } from "./overlay-store.ts";
import { selectionScrollOffset, type TranscriptScrollLayout } from "./scroll-anchor.ts";
import { ANIMATION_TICK_MS } from "./shared/animation-clock.ts";
import type { getTheme } from "./shared/theme.ts";
import { BRAILLE_SPINNER_TICK_MS } from "./shared/tui-visuals.ts";
import { createTranscriptCache } from "./transcript-layout.ts";
import type {
	InsightsPanelHitMap,
	SessionPickerHitMap,
	SessionTabItem,
	SessionTabsHitMap,
	ViewState,
	WelcomeSessionCard,
	WireHitMap,
} from "./view.ts";
import {
	renderTranscriptRow,
	renderView,
	shouldAnimateEffortPicker,
} from "./view.ts";
import { loadRecentWelcomeSessions, syncSessionTabs } from "./welcome-sessions.ts";

export interface FrameControllerDeps {
	activeRenderView: typeof renderView;
	panelOverlay?: () => () => string;
	clearPanelImage?: () => string;
	turnState: TurnState;
	overlays: TuiOverlayStore;
	input: InputState;
	autocompleteCache: ComposerAutocomplete["cache"];
	commandDescriptions: Map<string, string>;
	getMenuIdx: () => number;
	setMenuIdx: (idx: number) => void;
	getCwd: () => string;
	getActiveSessionId: () => string;
	getTheme: () => ReturnType<typeof getTheme>;
	isBusy: () => boolean;
	getTranscriptScroll: () => number;
	getLastMaxScroll: () => number;
	getLastScrolledBannerRows: () => number;
	getMouseDrag: () => MouseDragState;
	getSessionTabsOpen: () => boolean;
	getSessionTabsCache: () => SessionTabItem[];
	setSessionTabsCache: (tabs: SessionTabItem[]) => void;
	getSessionTabsSessionId: () => string;
	setSessionTabsSessionId: (id: string) => void;
	buildDynamicViewState: (ctx: {
		snapshot: ReturnType<TurnState["snapshot"]>;
		animationTimeMs: number;
		bgShells: number;
		recentSessions: WelcomeSessionCard[] | undefined;
		sessionTabs: SessionTabItem[] | undefined;
		menu: ViewState["menu"];
		selectionSpan: ViewState["selectionSpan"];
	}) => ViewState;
	onTranscriptRows: (rows: TranscriptRows | null) => void;
	onWireHitMap: (map: WireHitMap | null) => void;
	onSessionTabsHitMap: (map: SessionTabsHitMap | null) => void;
	onInsightsPanelHitMap: (map: InsightsPanelHitMap | null) => void;
	onSessionPickerHitMap: (map: SessionPickerHitMap | null) => void;
	onLayout: (layout: TranscriptScrollLayout) => void;
	frameIntervalMs?: number;
	inputFrameIntervalMs?: number;
	animationTickMs?: number;
	remoteSession?: boolean;
	output?: NodeJS.WriteStream;
	onTerminalClose?: (code: string) => void;
	onRenderError?: (error: unknown) => void;
	loadRecentSessions?: typeof loadRecentWelcomeSessions;
	syncTabs?: typeof syncSessionTabs;
	listRunningBgCount?: () => number;
	getDimensions?: () => { width: number; height: number };
	now?: () => number;
}

export interface FrameController {
	requestRender: () => void;
	renderNow: () => void;
	setTerminalSuspended: (suspended: boolean) => void;
	setInputFrame: (active: boolean) => void;
	getLastRenderedPlainLines: () => string[];
	dispose: () => void;
}

export function createFrameController(deps: FrameControllerDeps): FrameController {
	const now = deps.now ?? Date.now;
	const remoteSession = deps.remoteSession ?? Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
	const loadRecent = deps.loadRecentSessions ?? loadRecentWelcomeSessions;
	const syncTabs = deps.syncTabs ?? syncSessionTabs;
	const getDimensions = deps.getDimensions ?? (() => ({
		width: process.stdout.columns ?? 80,
		height: process.stdout.rows ?? 24,
	}));
	const listRunningBgCount = deps.listRunningBgCount ?? (() => {
		try {
			return listBackground().filter((entry) => entry.running).length;
		} catch {
			return 0;
		}
	});

	let lastRenderedPlainLines: string[] = [];
	let recentSessionsCache: WelcomeSessionCard[] | null = null;
	let recentSessionsAt = 0;
	let welcomeShowing = false;
	let idleMascotVisible = false;
	let uiVersion = 0;
	let animTickTimer: ReturnType<typeof setInterval> | null = null;
	let animTickMs = 0;
	let runningBackgroundShells = 0;
	let terminalSuspended = false;
	let inputFrame = false;

	const transcriptCache = createTranscriptCache(renderTranscriptRow);
	const writer = createFrameWriter({
		output: deps.output ?? process.stdout,
		synchronized: true,
		onClose:
			deps.onTerminalClose ??
			((code) => {
				process.stderr.write(`\n[core] terminal closed (${code})\n`);
				process.exit(0);
			}),
		onError:
			deps.onRenderError ??
			((error) => {
				process.stderr.write(`\n[core] render error: ${String(error)}\n`);
			}),
		// Hit-testing must use the ON-SCREEN frame, not the last computed one.
		onFrameCommitted: (lines) => {
			lastRenderedPlainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
		},
	});

	const render = (): void => {
		if (terminalSuspended) return;
		const { width, height } = getDimensions();
		const snapshot = deps.turnState.snapshot();
		const transcriptScroll = deps.getTranscriptScroll();
		const wasWelcomeShowing = welcomeShowing;
		welcomeShowing =
			(snapshot.rows.length === 0 || snapshot.rows.every((row) => row.kind === "system")) &&
			transcriptScroll === 0;
		if (welcomeShowing !== wasWelcomeShowing) queueMicrotask(() => requestRender());
		if (welcomeShowing && recentSessionsCache === null) {
			recentSessionsCache = loadRecent(deps.getCwd());
			recentSessionsAt = now();
		} else if (
			welcomeShowing &&
			recentSessionsCache !== null &&
			now() - recentSessionsAt > 10_000
		) {
			recentSessionsCache = loadRecent(deps.getCwd());
			recentSessionsAt = now();
		} else if (!welcomeShowing && recentSessionsCache !== null) {
			recentSessionsCache = null;
		}

		const activeSessionId = deps.getActiveSessionId();
		if (deps.getSessionTabsOpen()) {
			const firstUserRow = snapshot.rows.find(
				(row) => row.kind === "user" && row.content.trim().length > 0,
			);
			const activeTitleFallback = firstUserRow?.content;
			const currentTabs = deps.getSessionTabsCache();
			const activeTabEntry = currentTabs.find((t) => t.id === activeSessionId);
			const needsTitleFill = Boolean(
				activeTitleFallback && (!activeTabEntry || activeTabEntry.title === "New session"),
			);
			if (
				deps.getSessionTabsSessionId() !== activeSessionId ||
				currentTabs.length === 0 ||
				needsTitleFill
			) {
				deps.setSessionTabsCache(
					syncTabs(currentTabs, deps.getCwd(), activeSessionId, {
						limit: 5,
						activeTitleFallback,
					}),
				);
				deps.setSessionTabsSessionId(activeSessionId);
			}
		}

		const auto = deps.autocompleteCache.compute(deps.input.text, deps.input.cursor);
		let menuIdx = deps.getMenuIdx();
		if (menuIdx > auto.menuMatches.length - 1) {
			menuIdx = Math.max(0, auto.menuMatches.length - 1);
			deps.setMenuIdx(menuIdx);
		}
		const mouseDrag = deps.getMouseDrag();
		const activeSpan = mouseDrag.contentSpan ?? mouseDrag.held;
		const selectionSpan = activeSpan
			? contentSpanToScreen(
					activeSpan,
					selectionScrollOffset(
						deps.getLastMaxScroll(),
						transcriptScroll,
						deps.getLastScrolledBannerRows(),
					),
					1,
					lastRenderedPlainLines.length,
				)
			: mouseDrag.span;

		const viewState = deps.buildDynamicViewState({
			snapshot,
			animationTimeMs: remoteSession && welcomeShowing && !animTickTimer ? 0 : now(),
			bgShells: runningBackgroundShells,
			recentSessions: recentSessionsCache ?? undefined,
			sessionTabs: deps.getSessionTabsOpen() ? deps.getSessionTabsCache() : undefined,
			menu: auto.menuOpen
				? {
						matches: auto.menuMatches,
						selected: menuIdx,
						descriptions: deps.commandDescriptions,
						kind: auto.slashMenuOpen ? "slash" : "file",
						mentionDir: auto.mentionDir,
					}
				: null,
			selectionSpan,
		});

		const lines = deps.activeRenderView(viewState, {
			width,
			height,
			theme: deps.getTheme(),
			transcriptCache,
			onTranscriptRows: deps.onTranscriptRows,
			onWireHitMap: deps.onWireHitMap,
			onSessionTabsHitMap: deps.onSessionTabsHitMap,
			onInsightsPanelHitMap: deps.onInsightsPanelHitMap,
			onSessionPickerHitMap: deps.onSessionPickerHitMap,
			onIdleAnimation: (visible) => {
				if (idleMascotVisible === visible) return;
				idleMascotVisible = visible;
				queueMicrotask(() => requestRender());
			},
			onLayout: deps.onLayout,
		});

		writer.writeFrame({
			rawOverlay: deps.panelOverlay?.(),
			version: uiVersion,
			lines,
			cursor: { row: height, col: 0, visible: false },
		});
	};

	const scheduler = createRenderScheduler({
		clock: {
			now,
			queueMicrotask: (task) => queueMicrotask(task),
			setTimeout: (task, delayMs) => setTimeout(task, delayMs),
			clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		},
		frameIntervalMs: deps.frameIntervalMs ?? 32,
		inputFrameIntervalMs: deps.inputFrameIntervalMs ?? 16,
		render,
		onError:
			deps.onRenderError ??
			((error) => {
				process.stderr.write(`\n[core] render error: ${String(error)}\n`);
			}),
	});

	const requestRender = (): void => {
		if (terminalSuspended) return;
		const busy = deps.isBusy();
		const schedTickMs = scheduleRefreshIntervalMs(now());
		const cronPanelOpen = deps.overlays.cronPanel !== null;
		const fastAnimate =
			busy ||
			shouldAnimateEffortPicker(deps.overlays.effortPicker) ||
			detectUltrathink(deps.input.text) ||
			(welcomeShowing && !remoteSession) ||
			idleMascotVisible ||
			deps.overlays.swarmInspector !== null ||
			hasLiveSchedule();
		const animate = fastAnimate || cronPanelOpen || schedTickMs !== null;
		const tickMs =
			deps.animationTickMs ??
			(busy || welcomeShowing
				? BRAILLE_SPINNER_TICK_MS
				: fastAnimate
					? ANIMATION_TICK_MS
					: cronPanelOpen
						? 1_000
						: (schedTickMs ?? ANIMATION_TICK_MS));
		if (animate && (!animTickTimer || animTickMs !== tickMs)) {
			if (animTickTimer) clearInterval(animTickTimer);
			animTickMs = tickMs;
			animTickTimer = setInterval(() => requestRender(), tickMs);
			animTickTimer.unref?.();
		} else if (!animate && animTickTimer) {
			clearInterval(animTickTimer);
			animTickTimer = null;
		}
		runningBackgroundShells = listRunningBgCount();
		uiVersion += 1;
		scheduler.requestRender(uiVersion, inputFrame);
	};

	const clearImage = () => {
		const erase = deps.clearPanelImage?.();
		if (erase) (deps.output ?? process.stdout).write(erase);
	};
	const dispose = (): void => {
		if (animTickTimer) {
			clearInterval(animTickTimer);
			animTickTimer = null;
		}
		scheduler.dispose();
		writer.dispose();
		clearImage();
	};

	return {
		requestRender,
		renderNow: render,
		setTerminalSuspended: (suspended) => {
			terminalSuspended = suspended;
			if (suspended) { writer.cancelPendingOverlay(); clearImage(); }
		},
		setInputFrame: (active) => {
			inputFrame = active;
		},
		getLastRenderedPlainLines: () => lastRenderedPlainLines,
		dispose,
	};
}
