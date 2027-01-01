import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	writeSync,
} from "node:fs";
import { homedir, } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_THRESHOLD_TOKENS,
} from "../agent/compaction.ts";
import { isEvolutionEnabled, runQuery } from "../agent/query.ts";
import { detectUltrathink } from "../agent/ultrathink.ts";
import {
	setWorkStateSessionSource,
} from "../agent/workstate.ts";
import {
	type AttachedImage,
	extractDroppedImages,
	type VideoRef,
} from "../cli/at-mention.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import {
	persistUserAllowRule,
} from "../config/settings.ts";
import {
	harvestSessions,
	markHarvestOffered,
	recordScannedSessionCount,
	recordTasteHistoryDecision,
	shouldAutoHarvestTaste,
	shouldShowTasteAxis,
	tasteHistoryDecision,
} from "../corrections/session-harvest.ts";
import {
	type InspectableDetail,
	type InspectableSession,
} from "../director/session-list.ts";
import { configureAgentHistoryPersistence } from "../director/swarm-session.ts";
import { primeLearningCandidates } from "../harness/learning-runtime.ts";
import { createTurnState, mergeSessionDiff } from "../interactive-core/turn-state.ts";
import { formatMnemonicsProgress, onMnemonicsProgress } from "../memory/mnemonics-progress.ts";
import {
	type PeerChannelPeer,
	peerClientAwake,
} from "../peer-mcp/channel.ts";
import { onModeOverrideChange, setModeOverride } from "../permission/mode.ts";
import type { PermissionMode } from "../permission/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { resolveProviderConfig } from "../provider/index.ts";
import { sourceFromArg } from "../session/external-import.ts";
import {
	acquireSessionLease,
	readActiveSessionLease,
	releaseSessionLease,
} from "../session/live-lease.ts";
import { setSessionTitle } from "../session/meta.ts";
import {
	appendMessage,
	createSession,
	deleteSession,
	listSessions,
	readSessionAsync,
	setSessionClosedAt,
} from "../session/store.ts";
import { loadUsage } from "../session/usage.ts";
import {
	buildScheduleBadge,
	hasLiveSchedule,
	scheduleGlyphBlinkPhase,
} from "../tasks/schedule-badge.ts";
import {
	invalidateScheduleSummaryCache,
	listAllScheduledItems,
	listForegroundScheduledItems,
} from "../tasks/schedule-summary.ts";
import {
	clearAllSchedules,
	formatScheduleFireReminder,
	notifySessionActivity,
	setScheduleChangeListener,
	setScheduleFireListener,
} from "../tasks/session-scheduler.ts";
import {
	type ParsedMouse,
} from "../termio/parse-keypress.ts";
import { requestBackground } from "../tools/background-requests.ts";
import { type BgExitInfo, killAllBackground, setBackgroundExitListener } from "../tools/bg-process.ts";
import { clearTodosIfAllDone, getTodos } from "../tools/todo-write.ts";
import { configureWireIdentityContext, getActiveWireSession, wirePeerNameAsync } from "../tools/wire.ts";
import {
	formatWireMessage,
	isWireAcknowledgement,
	type WireMessage,
} from "../tools/wire-listener.ts";
import {
	setWireInboundHandler,
	setWireWakeHandler,
	stopWireListener,
	wireListenerStatus,
} from "../tools/wire-listener-singleton.ts";
import { startLoraBridge } from "../voice/lora.ts";
import { applyVoicePersona, createVoiceSpeaker } from "../voice/speak.ts";
import { buildActivityStream } from "./activity-model.ts";
import {
	createAttachmentController,
	seedInitialTranscript,
} from "./attachment-controller.ts";
import { createComposerAutocomplete } from "./composer-autocomplete.ts";
import { createComposerInputController } from "./composer-input-actions.ts";
import { applyComposerMenuAction } from "./composer-menu-actions.ts";
import { applyComposerVimAction } from "./composer-vim-actions.ts";
import {
	createEngineEventHandler,
	type LoraPendingTurn,
	type TurnClosedFacts,
} from "./engine-event-bridge.ts";
import { createFleetStore } from "./fleet-store.ts";
import { createFrameController } from "./frame-controller.ts";
import type { InputState } from "./input-state.ts";
import {
	type CoreAction,
} from "./keymap.ts";
import { createLoopController } from "./loop-controller.ts";
import { createModelController } from "./model-controller.ts";
import { applyMouseEffects } from "./mouse-effects.ts";
import {
	handleMouseEvent,
	initialMouseDragState,
	type MouseDragState,
	markDragMoved,
	type TranscriptRows,
} from "./mouse-handler.ts";
import {
	initialMouseMode,
	mouseEnterSequence,
	mouseExitSequence,
	usesNakataSelection,
} from "./mouse-mode.ts";
import { handleOverlayMouse } from "./overlay-mouse.ts";
import {
	handleOverlayHistoryNav,
	handleOverlayInterrupt,
	handleSwarmInspectorOverlayKey,
} from "./overlay-navigation.ts";
import { createOverlayStore } from "./overlay-store.ts";
import { createPeerComposer } from "./peer-composer.ts";
import { createTuiPeerPollers } from "./peer-pollers.ts";
import { createTuiPreferencesController } from "./preferences-controller.ts";
import { createReportPanel } from "./report-panel.ts";
import {
	createFleetProgressBridge,
	createPromptCacheKeepaliveBridge,
	createSystemMessageBridge,
	listSessionsWithTitles,
	wireInteractiveQuestionTools,
} from "./runtime-bridges.ts";
import {
	pageStep,
	selectionScrollOffset,
	type TranscriptScrollLayout,
} from "./scroll-anchor.ts";
import { createScrollLayoutController } from "./scroll-layout-controller.ts";
import {
	buildSessionPickerView,
	loadSessionPanelDetail as loadSessionPanelDetailFn,
	loadSessionPickerDetail as loadSessionPickerDetailFn,
	type SessionBrowserDeps,
	startSessionPickerTabIndex,
} from "./session-browser.ts";
import { createSessionLifecycleController } from "./session-lifecycle.ts";
import {
	createSessionOpsController,
	isCompactCommand,
	queueCompactWhileBusy,
} from "./session-ops-controller.ts";
import { shouldShowApiKeyWizard, showApiKeyWizard } from "./shared/ApiKeyWizard.ts";
import { resolveTranscriptWindow } from "./shared/App.tsx";
import { buildBtwPrompt, pickBtwFallbackAnswer } from "./shared/btw.ts";
import { appendHistory, loadHistory } from "./shared/history.ts";
import { buildTuiRuntime } from "./shared/index.tsx";
import { loadModelName, saveModelName } from "./shared/modelPersist.ts";
import { createOverlayKeyHandler } from "./shared/overlay-keys.ts";
import { type RunTurnDeps, runTurn } from "./shared/run-turn.ts";
import { showStartupPicker } from "./shared/StartupPicker.ts";
import {
	applyStartupSelection,
	explicitPermissionMode,
	hasExplicitStartupChoice,
	isStartupResume,
	nextTuiPermissionMode,
	persistStartupSelection,
	readStartupSelection,
	shouldShowStartupPicker,
	shouldSurfaceStartupLog,
} from "./shared/startup-picker.ts";
import { createSubmitHandler } from "./shared/submit-handler.ts";
import { getTheme, loadThemeName, saveThemeName, themeNames } from "./shared/theme.ts";
import type { ComposerEditState } from "./shared/vim.ts";
import { dispatchTuiSlashCommand } from "./slash-dispatch.ts";
import {
	createAwayRecapController,
	runStartupUpdateProbes,
	startCustomStatusPoller,
} from "./startup-probes.ts";
import { startupResumeRequest } from "./startup-resume.ts";
import { createStdinKeyRouter } from "./stdin-key-router.ts";
import {
	inspectorDetail as inspectorDetailFn,
	inspectorRowCount as inspectorRowCountFn,
	inspectorSessions as inspectorSessionsFn,
	type SwarmInspectorQueryDeps,
} from "./swarm-inspector-query.ts";
import { handleSwarmSubmit } from "./swarm-submit.ts";
import { delegateTerminalSession } from "./terminal-delegate.ts";
import { createToolOverlayController } from "./tool-overlay.ts";
import { finalizeTurn, prepareTurnSubmission } from "./turn-lifecycle.ts";
import type {
	DiffViewerView,
	InsightsPanelHitMap,
	InsightsPanelView,
	SessionPanelView,
	SessionPickerHitMap,
	SessionPickerView,
	SessionTabItem,
	SessionTabsHitMap,
	TurnSummary,
	WireHitMap,
} from "./view.ts";
import {
	diffViewerMaxScroll,
	formatPermissionDetail,
	LOGO_LINES,
	renderView,
	shiftPasteChips,
	toolHoverBlockAtScreenRow,
} from "./view.ts";
import { createVoicePttController } from "./voice-ptt-controller.ts";
import { startWireAutoListen } from "./wire-autolisten.ts";
import { createWirePresencePoller, type WireAgent } from "./wire-presence.ts";

/**
 * Core TUI entry: immediate-mode render loop over the bounded interactive-core
 * state. No React, no Ink reconciler, no yoga. Every frame re-derives the
 * visible lines from bounded state, so memory cannot accumulate.
 */

import {
	MAX_HISTORY_ENTRY_CHARS,
	MAX_QUEUED_CHARS,
	MAX_QUEUED_MESSAGES,
} from "./limits.ts";

export interface CoreMainOptions {
	renderView?: typeof renderView;
	toolHoverBlockAtScreenRow?: typeof toolHoverBlockAtScreenRow;
	insightsPanelMax?: (
		panel: InsightsPanelView,
		width: number,
		height: number,
		themeName: string,
	) => number;
	frameIntervalMs?: number;
	inputFrameIntervalMs?: number;
	animationTickMs?: number;
	formatToolDiff?: (name: string, input: unknown) => string | undefined;
	themeResolver?: {
		loadThemeName: () => string;
		getTheme: (name: string | undefined) => ReturnType<typeof getTheme>;
		saveThemeName: (name: string) => boolean;
		themeNames: () => string[];
	};
}

export async function coreMain(hooks?: CoreMainOptions): Promise<void> {
	const activeRenderView = hooks?.renderView ?? renderView;
	const activeHoverBlockAtRow = hooks?.toolHoverBlockAtScreenRow ?? toolHoverBlockAtScreenRow;
	const themeResolver = hooks?.themeResolver ?? {
		loadThemeName,
		getTheme,
		saveThemeName,
		themeNames,
	};
	// Instruction Compiler is enabled by default. Set SVELKA_COMPILE_INSTRUCTIONS=0
	// before launch to opt out for troubleshooting or compatibility checks.
	process.env.SVELKA_COMPILE_INSTRUCTIONS ??= "1";
	// `--compile-instructions` remains an explicit compatibility alias.
	if (process.argv.includes("--compile-instructions")) process.env.SVELKA_COMPILE_INSTRUCTIONS = "1";
	if (process.argv.includes("--explain-instruction")) {
		process.env.SVELKA_COMPILE_INSTRUCTIONS = "1";
		process.env.SVELKA_EXPLAIN_INSTRUCTION = "1";
	}
	if (!process.stdout.isTTY || !process.stdin.isTTY) {
		process.stderr.write(
			"nakata: the TUI needs an interactive terminal. For non-interactive use:\n" +
				'  bun run src/cli/headless.ts -p "your prompt"\n',
		);
		process.exit(1);
	}
	process.env.NAKATA_TUI_ACTIVE = "1";

	const onUnhandledRejection = (reason: unknown): void => {
		try {
			const dir = join(nakataStateHome(), "logs");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const text =
				reason instanceof Error
					? `${reason.message}\n${reason.stack ?? ""}`
					: String(reason);
			appendFileSync(
				join(dir, "tui-unhandled.log"),
				`${new Date().toISOString()} [unhandledRejection] ${text}\n`,
			);
		} catch {
			// Never let a background rejection dump minified bundle JS onto stderr over the TUI.
		}
	};
	process.on("unhandledRejection", onUnhandledRejection);

	const modeFromArgs = explicitPermissionMode();
	if (modeFromArgs) process.env.SVELKA_PERMISSION_MODE = modeFromArgs;

	// Taste learning is a one-time onboarding choice. After an accepted choice,
	// newly accumulated sessions are harvested silently off the startup critical
	// path so counting/reading session metadata never delays StartupPicker or the
	// first TUI frame.
	const cwd = process.cwd();
	const showPicker = shouldShowStartupPicker();
	let tasteAxis = false;
	let tasteDecision: "accepted" | "declined" | undefined;
	let sessionCountForTaste = 0;
	try {
		tasteDecision = tasteHistoryDecision(cwd);
		if (showPicker && tasteDecision === undefined) {
			// We only need the count here when onboarding has not been answered yet.
			sessionCountForTaste = listSessions(cwd, undefined, {
				includeFirstUserLine: false,
			}).length;
			tasteAxis = shouldShowTasteAxis({ projectKey: cwd, sessionCount: sessionCountForTaste });
		}
	} catch {
		tasteAxis = false;
		tasteDecision = undefined;
	}

	if (showPicker) {
		const selection = await showStartupPicker(tasteAxis);
		if (!selection) {
			process.off("unhandledRejection", onUnhandledRejection);
			return;
		}
		applyStartupSelection(selection);
		try {
			persistStartupSelection(selection);
		} catch {
			// Read-only config homes still get a usable interactive shell.
		}

		if (tasteAxis) {
			const accepted = selection.learnFromHistory === true;
			recordTasteHistoryDecision(cwd, accepted ? "accepted" : "declined");
			markHarvestOffered(cwd);
			if (accepted) {
				try {
					harvestSessions({ cwd });
					recordScannedSessionCount(cwd, sessionCountForTaste);
				} catch {
					// Keep the accepted decision but leave the scan count behind so a
					// future launch retries silently.
				}
			}
		}
		process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
	} else if (isStartupResume() && !hasExplicitStartupChoice()) {
		// --resume continues an existing session: reuse the last picker choices
		// instead of asking for the surface and permission mode again. Explicit
		// flags and env vars still win.
		const persisted = readStartupSelection();
		if (persisted) applyStartupSelection(persisted);
	}

	const startupModel = process.env.SVELKA_MODEL ?? loadModelName();
	const initialProviderConfig = resolveProviderConfig(
		startupModel,
		startupModel ? { explicit: true } : undefined,
	);
	if (shouldShowApiKeyWizard(initialProviderConfig)) {
		const wizardResult = await showApiKeyWizard(initialProviderConfig);
		if (wizardResult?.provider) {
			if (wizardResult.provider === "ollama") {
				process.env.SVELKA_PROVIDER = "ollama";
				process.env.OLLAMA_BASE_URL ??= wizardResult.ollamaBase ?? "http://localhost:11434";
				if (wizardResult.model) {
					process.env.SVELKA_MODEL = wizardResult.model;
					if (!loadModelName()) saveModelName(wizardResult.model);
				}
			} else if (wizardResult.key) {
				process.env.SVELKA_PROVIDER = wizardResult.provider;
			}
		}
		process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
	}

	const ac = new AbortController();
	if (tasteDecision === "accepted") {
		const tasteTimer = setTimeout(() => {
			if (ac.signal.aborted) return;
			try {
				const count = listSessions(cwd, undefined, {
					includeFirstUserLine: false,
				}).length;
				if (shouldAutoHarvestTaste({ projectKey: cwd, sessionCount: count })) {
					harvestSessions({ cwd });
					recordScannedSessionCount(cwd, count);
				}
			} catch {
				/* best-effort: taste learning must never block startup */
			}
		}, 1500);
		tasteTimer.unref();
		ac.signal.addEventListener("abort", () => clearTimeout(tasteTimer), { once: true });
	}
	let startupLogOpen = true;
	const runtime = await buildTuiRuntime(ac, (msg) => {
		if (startupLogOpen && shouldSurfaceStartupLog(msg))
			process.stderr.write(`${msg}\n`);
	});
	// Lazy subsystems (LspManager, McpManager) keep the startup logger and may
	// emit mid-session while the full-screen TUI owns the terminal. Close raw
	// stderr output once bootstrap finishes so late errors never bleed into UI.
	startupLogOpen = false;
	const startupConflictLease = readActiveSessionLease(runtime.ctx.cwd, runtime.session.id);
	if (!startupConflictLease) {
		setSessionClosedAt(runtime.session.id, runtime.ctx.cwd, undefined);
		acquireSessionLease(runtime.ctx.cwd, runtime.session.id);
	}

	const history = loadHistory().map((entry) => entry.slice(-MAX_HISTORY_ENTRY_CHARS));
	const input: InputState = {
		text: "",
		cursor: 0,
		history,
		historyIndex: history.length,
	};
	const editState: ComposerEditState = {
		vimMode: "insert",
		vimOperator: null,
		undoStack: [],
		redoStack: [],
		killRing: null,
	};
	let permissionMode: PermissionMode = runtime.permConfig.mode ?? "default";
	const overlays = createOverlayStore({
		requestRender: () => requestRender(),
	});
	// Live fleet/zeus/nest/agent progress cards, keyed by source.
	const fleetStore = createFleetStore();
	let fleetFocus: number | null = null;
	const kanyeBoot = process.env.SVELKA_VOICE_KANYE === "1";
	const voiceOutRef: { current: boolean } = {
		current: kanyeBoot || process.env.SVELKA_VOICE_REPLY === "1",
	};
	const voiceSpeaker = createVoiceSpeaker({
		voice: kanyeBoot ? "kanye" : (process.env.SVELKA_TTS_VOICE_ID?.trim() || "kanye"),
		onError: (err) => {
			turnState.apply({
				type: "system",
				content: `Voice playback error: ${err.message}`,
				isError: true,
			});
			requestRender();
		},
	});
	let voiceInputEnabled = kanyeBoot;
	let busy = false;
	let loraBridge: ReturnType<typeof startLoraBridge> | null = null;
	let loraPending: LoraPendingTurn | null = null;
	let turnStartMs = 0;
	let queued: string[] = [];
	const pendingRef: { current: string[] } = { current: [] };
	const pendingSystemRef: { current: string[] } = { current: [] };
	let lastActivity = Date.now();
	let recapFired = false;
	let cacheKeepalive: ReturnType<typeof createPromptCacheKeepaliveBridge> | null = null;
	const keepaliveSnapshotRef: {
		current: {
			sessionId: string;
			model: string;
			systemPrompt: string;
			messages: import("../types/core.ts").ConversationMessage[];
			tools: import("../types/core.ts").ToolDefinition[];
			reasoningEffort?: import("../types/core.ts").CompletionRequest["reasoningEffort"];
		} | null;
	} = { current: null };
	const runningToolIds = new Set<string>();
	const markActivity = (): void => {
		lastActivity = Date.now();
		recapFired = false;
	};
	let wireAgents: WireAgent[] = [];
	let wireDockOpen = false;
	let hoveredWirePeerId: string | null = null;
	let hoveredWireTrigger = false;
	let lastWireHitMap: WireHitMap | null = null;
	let sessionTabsOpen = false;
	let sessionTabsCache: SessionTabItem[] = [];
	let sessionTabsSessionId = "";
	let hoveredSessionTabId: string | null = null;
	let lastSessionTabsHitMap: SessionTabsHitMap | null = null;
	let lastInsightsPanelHitMap: InsightsPanelHitMap | null = null;
	let lastSessionPickerHitMap: SessionPickerHitMap | null = null;
	let overlayTapConsumed = false;
	let contextTokens = 0;
	let usageCodeChanges: { added: number; removed: number } = { added: 0, removed: 0 };
	let timestampStage = 0;
	let hoveredOutputRow: number | null = null;
	let mouseDrag: MouseDragState = initialMouseDragState();
	let lastTranscriptRows: TranscriptRows | null = null;
	const contextLimit = DEFAULT_THRESHOLD_TOKENS;
	let effort = process.env.SVELKA_EFFORT?.trim().toLowerCase() || "medium";
	let transcriptScroll = 0;
	const INITIAL_MAX_SCROLL = 100_000;
	let lastMaxScroll = INITIAL_MAX_SCROLL;
	let lastScrolledBannerRows = 0;
	let lastScrollLayout: TranscriptScrollLayout | undefined;
	let showAllLiftPending = false;
	let unseenBaseline: Set<string> | null = null;
	let customStatusText = "";
	let customStatusTimer: ReturnType<typeof setInterval> | null = null;
	const todoProgressSnapshot = (): { done: number; total: number } | undefined => {
		const todos = getTodos();
		if (todos.length === 0) return undefined;
		return { done: todos.filter((t) => t.status === "completed").length, total: todos.length };
	};
	let completionVerdict = "";
	let turnSummary: TurnSummary | null = null;
	let turnClosed: TurnClosedFacts | null = null;
	let turnErrored = false;
	const toolOverlayCtl = createToolOverlayController();
	const toolOverlay = toolOverlayCtl.overlay;
	let copyHint = "";
	let copyHintTimer: ReturnType<typeof setTimeout> | null = null;
	let showAllTranscript = false;
	let vimEnabled =
		process.env.SVELKA_VIM === "1"
			? true
			: process.env.SVELKA_VIM === "0"
				? false
				: Boolean(runtime.vimDefault);
	if (process.env.SVELKA_DEBUG_VIM === "1") {
		process.stderr.write(`[core] vimEnabled=${vimEnabled} env=${process.env.SVELKA_VIM}\n`);
	}
	editState.vimMode = vimEnabled ? "normal" : "insert";
	// Hide retired/legacy/low-signal commands from `/` autocomplete without
	// breaking direct invocation or existing tests.
	const hiddenAutocomplete = new Set([
		"import-claude",
		"listen",
		"wake",
		"install-github",
		"bug",
		"output-style",
		"release-notes",
		"sycophancy",
		"coach",
		"mesh",
		"upgrade",
	]);
	const commandNames = [
		...runtime.commandRegistry
			.infos()
			.map((c) => c.name)
			.filter((name) => !hiddenAutocomplete.has(name)),
		"peer",
		"preview",
	];
	const commandDescriptions = new Map(
		[
			...runtime.commandRegistry.infos().map((c) => [c.name, c.description] as const),
			["preview", "Open a local report · /preview benchmark or /preview <path> · F6 focus"] as const,
			["peer", "Route the composer to a live ChatGPT peer (/peer list, /peer A, /peer local)."] as const,
		],
	);
	let menuIdx = 0;
	let attachedImages: AttachedImage[] = [];
	let attachedVideos: VideoRef[] = [];
	const composerAutocomplete = createComposerAutocomplete({
		getCwd: () => runtime.ctx.cwd,
		commandNames,
		getInput: () => input,
	});
	const listDir = composerAutocomplete.listDir;
	const autocompleteCache = composerAutocomplete.cache;
	const isAutocompleteMenuOpen = composerAutocomplete.isMenuOpen;

	const turnState = createTurnState({
		maxRows: resolveTranscriptWindow(process.env.SVELKA_TRANSCRIPT_WINDOW),
		maxLiveTextBytes: 500_000,
		maxTranscriptBytes: 5_000_000,
	});
	const prefs = createTuiPreferencesController({
		themeResolver,
		initialMouseMode: initialMouseMode(
			process.env.SVELKA_MOUSE_TRACKING ?? process.env.SVELKA_MOUSE_MODE,
			runtime.mouseModeDefault,
		),
		getCwd: () => runtime.ctx.cwd,
		turnState,
		requestRender: () => requestRender(),
	});
	const { applyTheme, applyMouseMode } = prefs;
	const activeInsightsPanelMax = (ip: InsightsPanelView): number =>
		hooks?.insightsPanelMax
			? hooks.insightsPanelMax(
					ip,
					process.stdout.columns ?? 80,
					process.stdout.rows ?? 24,
					prefs.getThemeName(),
				)
			: 0;
	const toggleVisibleTools = (): void => {
		if (!turnState.toolCollapseExplicit) {
			const displayed = buildActivityStream(turnState.snapshot().rows, {
				toolCollapseExplicit: false,
				includeThinking: true,
			});
			if (displayed.some((r) => r.kind === "tool" && r.collapsed !== false)) {
				turnState.setCollapsed("tool", false);
				return;
			}
		}
		turnState.toggleCollapsed("tool");
	};
	let peerChannels: PeerChannelPeer[] = [];
	let peerTarget: PeerChannelPeer | null = null;
	const peerChannelHome = process.env.SVELKA_PEER_CHANNEL_HOME;
	const peerPollers = createTuiPeerPollers({
		cwd: runtime.ctx.cwd,
		channelHome: peerChannelHome,
		activityHome: process.env.SVELKA_PEER_ACTIVITY_HOME,
		setPeerChannels: (peers) => {
			peerChannels = peers;
		},
		getPeerTarget: () => peerTarget,
		setPeerTarget: (peer) => {
			peerTarget = peer;
		},
		turnState,
		requestRender: () => requestRender(),
	});
	const attachmentCtl = createAttachmentController({
		getCwd: () => runtime.ctx.cwd,
		getInput: () => input,
		getAttachedImages: () => attachedImages,
		setAttachedImages: (images) => {
			attachedImages = images;
		},
		getAttachedVideos: () => attachedVideos,
		setAttachedVideos: (videos) => {
			attachedVideos = videos;
		},
		clearPasteChips: () => composerInput.clearPasteChips(),
		turnState,
	});
	const {
		attachmentMetadata,
		reconcileAttachments,
		attachDroppedPaths,
		attachComposerPaths,
	} = attachmentCtl;
	const composerInput = createComposerInputController({
		input,
		attachDroppedPaths,
		getFleetGroups: () => fleetStore.groups,
		getFleetFocus: () => fleetFocus,
		setFleetFocus: (focus) => {
			fleetFocus = focus;
		},
		setTranscriptScroll: (next) => setTranscriptScroll(next),
		isBusy: () => busy,
		isPttBusy: () => pttCtl.isBusy(),
		pttCancelRecording: () => pttCtl.cancel(),
		abortTurn: () => {
			voiceSpeaker.stop();
			turnAcRef.current?.abort();
		},
		turnState,
		requestRender: () => requestRender(),
	});

	// Seed the transcript with the resumed session (auto-resume) or a welcome
	// banner so the screen is never empty at boot.
	seedInitialTranscript(
		turnState,
		runtime.initialMessages,
		`${LOGO_LINES.join("\n")}\nnakata ${runtime.model} · ${runtime.ctx.cwd}\n${prefs.getWelcomeTip()}\nType /help for commands.`,
	);
	if (runtime.initialMessages.length > 0) {
		usageCodeChanges = loadUsage(runtime.ctx.cwd, runtime.session.id).codeChanges;
	}

	const reportPanel = createReportPanel(
		() => runtime.ctx.cwd,
		() => requestRender(),
		(message) => showCopyHint(message, 4500),
	);
	runtime.ctx.preview = async (req) => {
		if (req.action === "close") {
			reportPanel.dispose();
			requestRender();
			return "Preview panel closed.";
		}
		const opened = await reportPanel.show(req.path ?? "benchmark", false, req.mode);
		if (!opened) return "Preview request superseded.";
		return `Preview opened: ${opened} (${req.mode ?? "preview"})`;
	};
	const frameCtl = createFrameController({
		panelOverlay: reportPanel.overlay,
		clearPanelImage: reportPanel.clearImage,
		activeRenderView: (state, view) => reportPanel.draw(
			state, view, activeRenderView, overlays.hasAnyOpen(), runtime.session.id,
		),
		turnState,
		overlays,
		input,
		autocompleteCache,
		commandDescriptions,
		getMenuIdx: () => menuIdx,
		setMenuIdx: (idx) => {
			menuIdx = idx;
		},
		getCwd: () => runtime.ctx.cwd,
		getActiveSessionId: () => runtime.session.id,
		getTheme: prefs.getTheme,
		isBusy: () => busy,
		getTranscriptScroll: () => transcriptScroll,
		getLastMaxScroll: () => lastMaxScroll,
		getLastScrolledBannerRows: () => lastScrolledBannerRows,
		getMouseDrag: () => mouseDrag,
		getSessionTabsOpen: () => sessionTabsOpen,
		getSessionTabsCache: () => sessionTabsCache,
		setSessionTabsCache: (tabs) => {
			sessionTabsCache = tabs;
		},
		getSessionTabsSessionId: () => sessionTabsSessionId,
		setSessionTabsSessionId: (id) => {
			sessionTabsSessionId = id;
		},
		frameIntervalMs: hooks?.frameIntervalMs,
		inputFrameIntervalMs: hooks?.inputFrameIntervalMs,
		animationTickMs: hooks?.animationTickMs,
		buildDynamicViewState: ({
			snapshot,
			animationTimeMs,
			bgShells,
			recentSessions,
			sessionTabs,
			menu,
			selectionSpan,
		}) => ({
			rows: snapshot.rows,
			pinnedPlan: snapshot.pinnedPlan,
			hiddenRows: snapshot.hiddenRows,
			toolCollapseExplicit: turnState.toolCollapseExplicit,
			input: input.text,
			cursor: input.cursor,
			composerTarget: peerTarget
				? `${peerTarget.actor}${peerClientAwake(peerTarget) ? " · recently polled" : " · queue only"}`
				: undefined,
			busy,
			busyElapsedMs: busy ? Date.now() - turnStartMs : 0,
			pttActive: pttCtl.isActive(),
			pttTranscribing: pttCtl.isTranscribing(),
			voiceInputEnabled: voiceInputEnabled && !process.env.SSH_CONNECTION && !process.env.SSH_TTY,
			animationTimeMs,
			isUltra: detectUltrathink(input.text),
			timestampStage,
			hoveredOutputRow,
			themeName: prefs.getThemeName(),
			modelName: runtime.model,
			cwd: runtime.ctx.cwd,
			permissionMode,
			contextTokens,
			contextLimit,
			sessionDiff: mergeSessionDiff(snapshot.sessionDiff, usageCodeChanges),
			goal: loopCtl.goalStatus(),
			queued,
			wireAgents,
			wireDockOpen,
			hoveredWirePeerId,
			hoveredWireTrigger,
			welcomeTip: prefs.getWelcomeTip(),
			permission: overlays.permission,
			permissionIndex: overlays.permissionIndex,
			question: overlays.currentQuestionState(),
			effort,
			modelPicker: overlays.modelPicker,
			effortPicker: overlays.effortPicker,
			skillPicker: overlays.skillPicker,
			themePicker: overlays.themePicker,
			helpPanel: overlays.helpPanel,
			cronPanel: overlays.cronPanel
				? (() => {
						const liveItems = listAllScheduledItems();
						const sel = Math.min(
							overlays.cronPanel.selected,
							Math.max(0, liveItems.length - 1),
						);
						return {
							items: liveItems,
							selected: sel,
							confirmCancel: overlays.cronPanel.confirmCancel,
							statusNote: overlays.cronPanel.statusNote,
						};
					})()
				: null,
			sessionConflict: overlays.sessionConflict,
			sessionPicker: overlays.sessionPicker,
			sessionPanel: overlays.sessionPanel,
			swarmInspector: overlays.swarmInspector
				? {
						stack: overlays.swarmInspector.stack,
						selected: overlays.swarmInspector.selected,
						scroll: overlays.swarmInspector.scroll,
						confirmCancel: overlays.swarmInspector.confirmCancel,
						sessions: inspectorSessions(),
						detail: inspectorDetail(),
					}
				: null,
			insightsPanel: overlays.insightsPanel,
			modelPanel: overlays.modelPanel,
			wirePicker: overlays.wirePicker,
			diffViewer: overlays.diffViewer,
			wireInbox: overlays.wireInbox,
			btwOverlay: overlays.btwOverlay,
			answerOverlay: overlays.answerOverlay,
			reverseSearch: overlays.reverseSearch,
			fleetGroups: fleetStore.groups,
			fleetFocus,
			toolOverlay,
			menu,
			chips: composerInput.getPasteChips(),
			selection: composerInput.getSelectionSpan(),
			attachments: attachmentMetadata(),
			recentSessions,
			sessionTabs,
			hoveredSessionTabId,
			bgShells,
			activeScheduleBadge: buildScheduleBadge(),
			activeSchedules: listForegroundScheduledItems(),
			scheduleGlyphBlink: hasLiveSchedule() && scheduleGlyphBlinkPhase() === 1,
			customStatus: customStatusText,
			wireStatus: (() => {
				const w = wireListenerStatus();
				return { on: w.on, queued: w.queued, error: Boolean(w.lastError) };
			})(),
			rotatingTip: prefs.getRotatingTip(),
			todoProgress: todoProgressSnapshot(),
			completionVerdict,
			turnSummary,
			copyHint,
			transcriptScroll,
			unseenMessages: unseenBaseline
				? snapshot.rows.filter((row) => row.kind === "assistant" && !unseenBaseline!.has(row.id)).length
				: 0,
			selectionSpan,
		}),
		onTranscriptRows: (rows) => {
			lastTranscriptRows = rows;
		},
		onWireHitMap: (map) => {
			lastWireHitMap = map;
		},
		onSessionTabsHitMap: (map) => {
			lastSessionTabsHitMap = map;
		},
		onInsightsPanelHitMap: (map) => {
			lastInsightsPanelHitMap = map;
		},
		onSessionPickerHitMap: (map) => {
			lastSessionPickerHitMap = map;
		},
		onLayout: (layout) => scrollLayoutCtl.handleLayout(layout),
	});
	const requestRender = (): void => frameCtl.requestRender();
	prefs.startTipRotation();
	const scrollLayoutCtl = createScrollLayoutController({
		initialMaxScroll: INITIAL_MAX_SCROLL,
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScrollValue: (next) => {
			transcriptScroll = next;
		},
		getLastMaxScroll: () => lastMaxScroll,
		setLastMaxScroll: (next) => {
			lastMaxScroll = next;
		},
		getLastScrolledBannerRows: () => lastScrolledBannerRows,
		setLastScrolledBannerRows: (rows) => {
			lastScrolledBannerRows = rows;
		},
		getLastScrollLayout: () => lastScrollLayout,
		setLastScrollLayout: (layout) => {
			lastScrollLayout = layout;
		},
		getShowAllLiftPending: () => showAllLiftPending,
		setShowAllLiftPending: (pending) => {
			showAllLiftPending = pending;
		},
		getShowAllTranscript: () => showAllTranscript,
		setUnseenBaseline: (baseline) => {
			unseenBaseline = baseline;
		},
		getMouseDrag: () => mouseDrag,
		setMouseDrag: (drag) => {
			mouseDrag = drag;
		},
		getLastTranscriptRows: () => lastTranscriptRows,
		turnState,
		requestRender,
	});
	const { setTranscriptScroll, updateDragAutoScroll } = scrollLayoutCtl;
	const showCopyHint = (
		hint: string,
		durationMs: number,
		opts?: { unref?: boolean },
	): void => {
		if (copyHintTimer) clearTimeout(copyHintTimer);
		copyHint = hint;
		copyHintTimer = setTimeout(() => {
			copyHint = "";
			requestRender();
		}, durationMs);
		if (opts?.unref) copyHintTimer.unref?.();
		requestRender();
	};
	// Pollers may synchronously emit their first snapshot. Start them only after
	// requestRender exists, otherwise an already-online peer can trigger a TDZ
	// crash during TUI boot.
	peerPollers.start();
	const pttCtl = createVoicePttController({
		isVoiceInputEnabled: () => voiceInputEnabled,
		isBusy: () => busy,
		isVimNormal: () => vimEnabled && editState.vimMode === "normal",
		hasAnyOverlay: () => overlays.hasAnyOpen(),
		hasPendingWizard: () => overlays.hasPendingWizard(),
		getInput: () => input,
		getSelAnchor: () => composerInput.getSelAnchor(),
		clearSelectionAndPasteChips: () => composerInput.clearSelectionAndPasteChips(),
		turnState,
		requestRender,
	});
	customStatusTimer = startCustomStatusPoller({
		getCommand: () => runtime.statusLineCmd,
		getCwd: () => runtime.ctx.cwd,
		setCustomStatusText: (text) => {
			customStatusText = text;
		},
		requestRender,
	});
	// Away Summary (TUI1 parity): when SVELKA_AWAY_SUMMARY=1 and the session is
	// idle past the threshold, summarise recent messages and print a recap card.
	const awayRecapCtl = createAwayRecapController({
		getCwd: () => runtime.ctx.cwd,
		getSessionId: () => runTurnDeps.sessionRef.current.id,
		getProvider: () => runTurnDeps.providerRef.current,
		getModel: () => runTurnDeps.modelRef.current,
		isBusy: () => busy,
		getLastActivity: () => lastActivity,
		getRecapFired: () => recapFired,
		setRecapFired: (fired) => {
			recapFired = fired;
		},
		turnState,
		requestRender,
	});
	// Startup update probes (passive notice + interactive upgrade prompt):
	// fire-and-forget so boot never blocks on npm registry round-trips.
	void runStartupUpdateProbes({
		getCwd: () => runtime.ctx.cwd,
		getAskUser: () => runtime.ctx.askUser,
		commandRegistry: runtime.commandRegistry,
		getLiveContext: () => runtime.getLiveContext(),
		turnState,
		requestRender,
	});
	// Surface local Mnemonics model loading ("Loading weights N%") in the status bar.
	onMnemonicsProgress((progress) => {
		showCopyHint(
			progress.pct >= 100
				? `✓ memory · ${progress.label} done`
				: formatMnemonicsProgress(progress),
			progress.pct >= 100 ? 1500 : 4000,
			{ unref: true },
		);
	});
	if (isEvolutionEnabled(undefined)) {
		setTimeout(() => {
			primeLearningCandidates(runtimeHome()).catch(() => {});
		}, 1_000).unref?.();
	}
	const onResize = () => {
		// Resize must PRESERVE the reading position, not force the bottom. A
		// follower (offset 0) stays following; a scrolled-up reader keeps their
		// message and the next render's onLayout resolves its new row geometry.
		requestRender();
	};
	process.stdout.on("resize", onResize);
	const handleMouse = (mouse: ParsedMouse): void => {
		const mouseMode = prefs.getMouseMode();
		const lastRenderedPlainLines = frameCtl.getLastRenderedPlainLines();
		if (
			handleOverlayMouse(mouse, {
				...overlays.accessors,
				getColumns: () => process.stdout.columns ?? 80,
				getMouseMode: () => mouseMode,
				showCopyHint,
				getInsightsPanelMax: activeInsightsPanelMax,
				getInsightsPanelHitMap: () => lastInsightsPanelHitMap,
				getSessionPickerHitMap: () => lastSessionPickerHitMap,
				sessionBrowser,
				loadSessionPickerDetail,
				getOverlayTapConsumed: () => overlayTapConsumed,
				setOverlayTapConsumed: (value) => {
					overlayTapConsumed = value;
				},
				getTranscriptScroll: () => transcriptScroll,
				setTranscriptScroll,
				getLastRenderedPlainLines: frameCtl.getLastRenderedPlainLines,
				requestRender,
			})
		) {
			return;
		}
		if (!overlays.hasAnyOpen() && reportPanel.mouse(
			mouse, lastRenderedPlainLines, lastTranscriptRows,
		)) return;
		const result = handleMouseEvent(mouseDrag, mouse, {
			width: process.stdout.columns ?? 80,
			plainLines: lastRenderedPlainLines,
			scrollOffsetRows: selectionScrollOffset(lastMaxScroll, transcriptScroll, lastScrolledBannerRows),
			transcriptRows: lastTranscriptRows,
			wireHitMap: lastWireHitMap,
			sessionTabsHitMap: lastSessionTabsHitMap,
			overlayOpen: overlays.hasAnyOpen(),
			fullTracking: usesNakataSelection(mouseMode),
			copyOnSelect: mouseMode === "copy",
			getTranscriptContentLines: lastScrollLayout?.getContentPlainLines ?? null,
			contentBias: lastScrollLayout?.contentBias,
		});
		if (process.env.SVELKA_DEBUG_MOUSE === "1" && mouse.action === "press") {
			try {
				const line = lastRenderedPlainLines[mouse.row - 1] ?? "";
				(require("node:fs") as typeof import("node:fs")).appendFileSync(
					"/tmp/nakata-mouse.log",
					`${Date.now()} press row=${mouse.row} col=${mouse.col} mode=${mouseMode} ` +
						`scroll=${transcriptScroll} frameLines=${lastRenderedPlainLines.length} ` +
						`effects=[${result.effects.map((e) => e.type).join(",")}] ` +
						`line=${JSON.stringify(line.slice(0, 50))}\n`,
				);
			} catch {
				/* best-effort */
			}
		}
		mouseDrag = result.state;
		updateDragAutoScroll();
		if (
			applyMouseEffects(result.effects, {
				...overlays.accessors,
				getColumns: () => process.stdout.columns ?? 80,
				isBusy: () => busy,
				getTranscriptScroll: () => transcriptScroll,
				setTranscriptScroll,
				getMouseDrag: () => mouseDrag,
				setMouseDrag: (next) => {
					mouseDrag = next;
				},
				showCopyHint,
				triggerInterrupt: () => applyAction({ type: "interrupt" }),
				turnState,
				toggleVisibleTools,
				getWireDockOpen: () => wireDockOpen,
				setWireDockOpen: (open) => {
					wireDockOpen = open;
				},
				toggleCronPanel: () => {
					if (overlays.cronPanel) {
						overlays.cronPanel = null;
					} else {
						invalidateScheduleSummaryCache();
						overlays.cronPanel = { selected: 0, confirmCancel: null, statusNote: null };
					}
					requestRender();
				},
				refreshWirePresence: () => wirePresencePoller.refresh(),
				getWireAgents: () => wireAgents,
				getInput: () => input,
				clearSelectionAndPasteChips: composerInput.clearSelectionAndPasteChips,
				clearPasteChips: composerInput.clearPasteChips,
				reconcileAttachments,
				getSessionTabsCache: () => sessionTabsCache,
				setSessionTabsCache: (tabs) => {
					sessionTabsCache = tabs;
				},
				setSessionTabsOpen: (open) => {
					sessionTabsOpen = open;
				},
				setLastSessionTabsHitMap: (map) => {
					lastSessionTabsHitMap = map;
				},
				activateSession,
				startFreshSession,
				getTimestampStage: () => timestampStage,
				setTimestampStage: (stage) => {
					timestampStage = stage;
				},
				getLastSessionTabsHitMap: () => lastSessionTabsHitMap,
				getLastWireHitMap: () => lastWireHitMap,
				getLastRenderedPlainLines: frameCtl.getLastRenderedPlainLines,
				getHoveredSessionTabId: () => hoveredSessionTabId,
				setHoveredSessionTabId: (id) => {
					hoveredSessionTabId = id;
				},
				getHoveredWirePeerId: () => hoveredWirePeerId,
				setHoveredWirePeerId: (id) => {
					hoveredWirePeerId = id;
				},
				getHoveredWireTrigger: () => hoveredWireTrigger,
				setHoveredWireTrigger: (hovered) => {
					hoveredWireTrigger = hovered;
				},
				getHoveredOutputRow: () => hoveredOutputRow,
				setHoveredOutputRow: (row) => {
					hoveredOutputRow = row;
				},
				hoverBlockAtRow: activeHoverBlockAtRow,
				requestRender,
			})
		) {
			return;
		}
		requestRender();
	};

	const modeUnsubscribe = onModeOverrideChange((mode) => {
		const next = mode ?? runtime.permConfig.mode ?? "autoMode";
		permissionMode = next;
		runtime.ctx.permissionMode = next;
		requestRender();
	});

	const handleQuestionAction = overlays.handleQuestionAction;

	// Wire presence poller: read live peers from the socket mesh directory and
	// re-render the intercom-style presence band when the set changes.
	const wirePresencePoller = createWirePresencePoller({
		intervalMs: 1000,
		onUpdate: (agents) => {
			wireAgents = agents.filter((agent) => agent.id !== getActiveWireSession()?.id);
			if (hoveredWirePeerId && !wireAgents.some((a) => a.id === hoveredWirePeerId)) {
				hoveredWirePeerId = null;
			}
			if (overlays.wirePicker) {
				const peers = wireAgents
					.filter((a) => a.status === "online")
					.map(({ id, hostname, client, live }) => ({ id, hostname, client, live }));
				overlays.wirePicker = {
					peers,
					selected: Math.min(overlays.wirePicker.selected, Math.max(0, peers.length - 1)),
				};
			}
			requestRender();
		},
		onClear: () => {
			wireAgents = [];
			hoveredWirePeerId = null;
			if (overlays.wirePicker) overlays.wirePicker = { peers: [], selected: 0 };
			requestRender();
		},
	});
	wirePresencePoller.start();

	const onPermission = (call: {
		name: string;
		input?: unknown;
	}): Promise<"allow" | "deny"> => {
		return new Promise((resolve) => {
			overlays.permissionIndex = 0;
			overlays.permission = {
				toolName: call.name,
				detail: formatPermissionDetail(call.input),
				resolve: (decision) => {
					overlays.permission = null;
					if (decision === "allow-always") {
						if (!(runtime.permConfig.allow ?? []).includes(call.name)) {
							runtime.permConfig.allow = [...(runtime.permConfig.allow ?? []), call.name];
						}
						persistUserAllowRule(call.name, runtime.ctx.cwd);
					}
					resolve(decision === "deny" ? "deny" : "allow");
					requestRender();
				},
			};
			requestRender();
		});
	};

	const onQuestion = overlays.openQuestion;
	wireInteractiveQuestionTools(runtime.ctx, {
		openQuestion: onQuestion,
		pushPendingPrompt: (prompt) => {
			pendingRef.current.push(prompt);
		},
	});
	const turnAcRef: { current: AbortController | null } = { current: null };
	const steeringAcRef: { current: AbortController } = {
		current: new AbortController(),
	};
	const steering = {
		signal: () => steeringAcRef.current.signal,
		acknowledge: () => {
			if (steeringAcRef.current.signal.aborted) {
				steeringAcRef.current = new AbortController();
			}
		},
	};
	const suppressedEngineSystems = new Map<string, number>();
	const runTurnDeps: RunTurnDeps = {
		ctx: runtime.ctx,
		model: runtime.model,
		maxTokens: runtime.maxTokens,
		registry: runtime.registry,
		permConfig: runtime.permConfig,
		runtime,
		setMessages: createSystemMessageBridge({
			getLoraPending: () => loraPending,
			suppressedEngineSystems,
			turnState,
			requestRender,
		}),
		setContextTokens: (n: number) => {
			contextTokens = n;
			runTurnDeps.contextTokens = n;
			requestRender();
		},
		sessionRef: { current: runtime.session },
		modelRef: { current: runtime.model },
		providerRef: { current: runtime.provider },
		systemPromptRef: {
			current: kanyeBoot
				? applyVoicePersona(runtime.systemPrompt, "kanye")
				: runtime.systemPrompt,
		},
		keepaliveSnapshotRef,
		turnAcRef,
		pendingRef,
		pendingSystemRef,
		contextTokens: 0,
		hooks: runtime.hooks,
		refreshUsage: () => {
			const usage = loadUsage(runtime.ctx.cwd, runTurnDeps.sessionRef.current.id);
			if (usage.context > 0) {
				contextTokens = usage.context;
				runTurnDeps.contextTokens = usage.context;
			}
			usageCodeChanges = usage.codeChanges;
			requestRender();
		},
		voiceOutRef,
		onPermission,
		speakResponse: (spokenText: string) => {
			if (!voiceOutRef.current) return;
			void voiceSpeaker.speak(spokenText);
		},
		isCommandAttempt: (text: string) => {
			const trimmed = text.trim();
			if (!trimmed.startsWith("/")) return false;
			return extractDroppedImages(trimmed, runtime.ctx.cwd).images.length === 0;
		},
		setQueued: (q: string[]) => {
			let chars = 0;
			const bounded = q.slice(-MAX_QUEUED_MESSAGES).filter((message) => {
				chars += message.length;
				return chars <= MAX_QUEUED_CHARS;
			});
			pendingRef.current = bounded;
			queued = bounded;
		},
		steering,
		rolloverCompactedSession: (previous, compacted) =>
			sessionCtl.rolloverCompactedSession(previous, compacted),
		onEngineEvent: createEngineEventHandler({
			getLoraPending: () => loraPending,
			toolOverlayCtl,
			emitZeusProgress: (ev) => runtime.zeusProgressRef.current?.(ev),
			invalidateAutocompleteCache: () => autocompleteCache.invalidate(),
			turnState,
			runningToolIds,
			armCacheKeepalive: () => cacheKeepalive?.arm(),
			formatToolDiff: hooks?.formatToolDiff,
			suppressedEngineSystems,
			setTurnClosed: (facts) => {
				turnClosed = facts;
			},
			setTurnErrored: (errored) => {
				turnErrored = errored;
			},
			setCompletionVerdict: (verdict) => {
				completionVerdict = verdict;
			},
			requestRender,
		}),
	};

	cacheKeepalive = createPromptCacheKeepaliveBridge({
		getProvider: () => runTurnDeps.providerRef.current,
		getModel: () => runTurnDeps.modelRef.current,
		getSystemPrompt: () => runTurnDeps.systemPromptRef.current,
		getTools: () => runTurnDeps.registry.toVisibleDefinitions(),
		getSessionId: () => runTurnDeps.sessionRef.current?.id,
		getCwd: () => runtime.ctx.cwd,
		getReasoningEffort: () =>
			effort as import("../types/core.ts").CompletionRequest["reasoningEffort"],
		getSnapshot: () => {
			const snap = keepaliveSnapshotRef.current;
			return snap && snap.sessionId === runTurnDeps.sessionRef.current?.id
				? snap
				: undefined;
		},
		isBusy: () => busy,
		isToolRunning: () => runningToolIds.size > 0,
	});

	runtime.setLiveContextProvider(() => ({
		...runtime.buildCommandContext(),
		model: runtime.model,
		sessionId: runTurnDeps.sessionRef.current.id,
		sessionPath: runTurnDeps.sessionRef.current.path,
		permissions: { ...runtime.permConfig, mode: permissionMode },
	}));

	const fleetBridge = createFleetProgressBridge({
		fleetStore,
		isInspectorOpen: () => overlays.swarmInspector !== null,
		turnState,
		requestRender,
	});
	runtime.zeusProgressRef.current = (ev) => fleetBridge.push(ev);

	const diffViewerMax = (dv: DiffViewerView): number =>
		diffViewerMaxScroll(dv.diff, process.stdout.rows ?? 24, process.stdout.columns ?? 80);

	const inspectorOwnerId = (): string => runTurnDeps.sessionRef.current.id;
	setWorkStateSessionSource(() => runTurnDeps.sessionRef.current.id);
	configureAgentHistoryPersistence(join(nakataStateHome(homedir()), "agent-history.json"));
	const inspectorQuery: SwarmInspectorQueryDeps = {
		getInspector: () => overlays.swarmInspector,
		getCwd: () => runtime.ctx.cwd,
		ownerId: inspectorOwnerId,
	};
	const inspectorSessions = (): InspectableSession[] => inspectorSessionsFn(inspectorQuery);
	const inspectorDetail = (): InspectableDetail | null => inspectorDetailFn(inspectorQuery);
	const inspectorRowCount = (): number => inspectorRowCountFn(inspectorQuery);
	const sessionBrowser: SessionBrowserDeps = {
		getCwd: () => runtime.ctx.cwd,
		requestRender,
		isCurrentPicker: (sp) => overlays.sessionPicker === sp,
		isCurrentPanel: (sp) => overlays.sessionPanel === sp,
	};
	const loadSessionPickerDetail = (sp: SessionPickerView): void => {
		loadSessionPickerDetailFn(sp, sessionBrowser);
	};

	const openSessionPicker = (initialQuery?: string, initialTab?: "local" | "all" | "external"): void => {
		overlays.sessionPicker = buildSessionPickerView(sessionBrowser);
		if (initialTab) {
			overlays.sessionPicker.tab = initialTab;
		}
		if (initialQuery) {
			overlays.sessionPicker.query = initialQuery.replace(/\s+/g, " ").trim().slice(0, 256);
			overlays.sessionPicker.selected = 0;
		}
		loadSessionPickerDetail(overlays.sessionPicker);
		requestRender();
	};

	const loadSessionDetail = (sp: SessionPanelView) => {
		loadSessionPanelDetailFn(sp, sessionBrowser);
	};

	const modelCtl = createModelController({
		runtime,
		turnState,
		runTurnDeps,
		getEffort: () => effort,
		setEffort: (level) => {
			effort = level;
		},
		getModelPicker: () => overlays.modelPicker,
		getModelPanel: () => overlays.modelPanel,
		requestRender,
	});
	const {
		applyModel,
		applyEffort,
		runModelPickTest,
		runPanelModelTest,
		refreshOllamaModels,
		startOllamaPull,
	} = modelCtl;

	const sessionCtl = createSessionLifecycleController({
		runtime,
		turnState,
		runTurnDeps,
		formatToolDiff: hooks?.formatToolDiff,
		closeOverlaysForConflict: overlays.closeSessionOverlaysForConflict,
		setSessionConflict: overlays.accessors.setSessionConflict,
		getSessionConflict: overlays.accessors.getSessionConflict,
		setContextTokens: (tokens) => {
			contextTokens = tokens;
		},
		setUsageCodeChanges: (codeChanges) => {
			usageCodeChanges = codeChanges;
		},
		getSessionTabsOpen: () => sessionTabsOpen,
		getSessionTabsCache: () => sessionTabsCache,
		setSessionTabsCache: (tabs) => {
			sessionTabsCache = tabs;
		},
		setSessionTabsSessionId: (id) => {
			sessionTabsSessionId = id;
		},
		resetViewStateForSessionSwap: () => {
			usageCodeChanges = { added: 0, removed: 0 };
			setTranscriptScroll(0);
			lastMaxScroll = INITIAL_MAX_SCROLL;
			lastScrollLayout = undefined;
			unseenBaseline = null;
			turnSummary = null;
			completionVerdict = "";
			hoveredOutputRow = null;
			hoveredSessionTabId = null;
			hoveredWireTrigger = false;
			mouseDrag = initialMouseDragState();
		},
		requestRender,
	});
	const {
		openSessionConflictPrompt,
		activateSession,
		resolveSessionConflict,
		activateExternalSession,
		startFreshSession,
		installCompactedSession,
	} = sessionCtl;

	const sessionOpsCtl = createSessionOpsController({
		...overlays.accessors,
		getCwd: () => runtime.ctx.cwd,
		getSessionId: inspectorOwnerId,
		getModel: () => runTurnDeps.modelRef.current,
		getProvider: () => runTurnDeps.providerRef.current,
		getPermissionMode: () => permissionMode,
		getToolCount: () => runtime.registry.toDefinitions().length,
		getCommandCount: () => runtime.commandRegistry.infos().length,
		getMcpConnectedNames: () => runtime.mcp.serverNames(),
		getMcpDeferredNames: () => runtime.mcp.deferredServerNames(),
		getFleetGroups: () => fleetStore.groups,
		getFleetFocus: () => fleetFocus,
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScroll,
		isBusy: () => busy,
		setBusy: (value) => {
			busy = value;
		},
		setTurnStartMs: (ms) => {
			turnStartMs = ms;
		},
		turnState,
		installCompactedSession,
		onCompactSettled: () => {
			drainQueued();
		},
		requestRender,
	});
	const {
		closeSwarmInspector,
		openSwarmWorkerView,
		openSwarmInspector,
		openInsights,
		runManualCompact,
		runRecap,
	} = sessionOpsCtl;

	// Resolve interactive startup resume after the runtime exists:
	//   bare --resume/-r/--conversation -> open interactive history picker
	//   --resume <id/#>                 -> load that exact local session
	//   --resume <words/phrase>         -> open picker pre-filtered with query
	//   --resume @source                -> import the selected external session
	// --continue/-c remains the explicit "load newest immediately" path.
	const startupResume = startupResumeRequest(process.argv.slice(2));
	if (startupConflictLease && !startupResume.requested) {
		// --continue / --auto targeted a session already open in another live terminal:
		// park on a fresh fallback session and ask the user whether to fork or attach.
		const conflictedId = runtime.session.id;
		const conflictedCwd = runtime.ctx.cwd;
		const conflictedMeta = listSessions(conflictedCwd).find((s) => s.id === conflictedId) ?? { id: conflictedId };
		const fallback = createSession(conflictedCwd);
		acquireSessionLease(conflictedCwd, fallback.id);
		runtime.session = fallback;
		runTurnDeps.sessionRef.current = fallback;
		runtime.setShadowSession?.(fallback.id);
		contextTokens = 0;
		runTurnDeps.contextTokens = 0;
		turnState.clear();
		openSessionConflictPrompt(conflictedMeta, conflictedCwd, startupConflictLease);
	}
	const externalSource = startupResume.selector ? sourceFromArg(startupResume.selector) : undefined;
	const externalSelector = externalSource && startupResume.index >= 0
		? process.argv.slice(2)[startupResume.index + 2]
		: undefined;
	if (externalSource) {
		activateExternalSession(externalSource, externalSelector);
	} else if (startupResume.requested && startupResume.selector) {
		const isDirectTarget =
			!/\s/.test(startupResume.selector) &&
			(/^\d+$/.test(startupResume.selector) ||
				listSessions(runtime.ctx.cwd).some(
					(s) => s.id === startupResume.selector || s.id.startsWith(startupResume.selector!),
				));
		if (isDirectTarget) {
			activateSession(startupResume.selector);
		} else {
			openSessionPicker(startupResume.selector);
		}
	} else if (startupResume.requested) {
		openSessionPicker();
	}

	const startBtw = (sideQuestion: string): void => {
		if (!sideQuestion) {
			turnState.apply({ type: "system", content: "Usage: /btw <your question>", isError: true });
			requestRender();
			return;
		}
		overlays.btwAbort?.abort();
		const controller = new AbortController();
		overlays.btwAbort = controller;
		overlays.btwOverlay = { question: sideQuestion, status: "loading", response: "", scroll: 0 };
		requestRender();
		void (async () => {
			try {
				const messages = await readSessionAsync(
					runTurnDeps.sessionRef.current.id,
					runtime.ctx.cwd,
					undefined,
					1200,
				);
				messages.push({ type: "user", content: buildBtwPrompt(sideQuestion), timestamp: new Date().toISOString() });
				let answer = "";
				for await (const event of runQuery({
					provider: runTurnDeps.providerRef.current,
					model: runTurnDeps.modelRef.current,
					systemPrompt: runTurnDeps.systemPromptRef.current,
					maxTokens: 2048,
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
					signal: AbortSignal.any([runtime.signal, controller.signal]),
				})) {
					if (event.type === "text" && event.content) {
						answer = (answer + event.content).slice(-24_000);
						if (overlays.btwOverlay?.question === sideQuestion) {
							overlays.btwOverlay.response = answer;
							requestRender();
						}
						continue;
					}
					if (event.type === "done" && !answer.trim()) {
						const fallback = pickBtwFallbackAnswer(event.messages);
						if (fallback) {
							answer = fallback.slice(-24_000);
							if (overlays.btwOverlay?.question === sideQuestion) overlays.btwOverlay.response = answer;
						}
					}
				}
				if (controller.signal.aborted || overlays.btwOverlay?.question !== sideQuestion) return;
				overlays.btwOverlay.status = answer.trim() ? "done" : "error";
				if (!answer.trim())
					overlays.btwOverlay.error =
						"The model returned no answer for this side question. Try rephrasing, or ask in a normal turn.";
			} catch (error) {
				if (controller.signal.aborted || overlays.btwOverlay?.question !== sideQuestion) return;
				overlays.btwOverlay.status = "error";
				overlays.btwOverlay.error = error instanceof Error ? error.message : String(error);
			} finally {
				if (overlays.btwAbort === controller) overlays.btwAbort = null;
				requestRender();
			}
		})();
	};



	// GPT Live handles audio directly; its input transcript stays in the draft.
	const pttStart = pttCtl.start;
	const pttEnd = pttCtl.end;
	const pttCancelRecording = pttCtl.cancel;

	const drainQueued = (): boolean => {
		while (pendingRef.current.length > 0 && !busy) {
			const next = pendingRef.current.shift();
			if (next === undefined) break;
			queued = pendingRef.current;
			requestRender();
			submit(next);
		}
		return busy;
	};

	const drainPendingSystem = ({ abortedOrFailed }: { abortedOrFailed: boolean }): boolean => {
		if (pendingSystemRef.current.length === 0 || busy) return busy;
		if (abortedOrFailed || turnAcRef.current?.signal.aborted) {
			for (const notice of pendingSystemRef.current.splice(0)) {
				if (notice.trim()) {
					appendMessage(runTurnDeps.sessionRef.current, { type: "system", content: notice });
				}
			}
			return busy;
		}
		while (pendingSystemRef.current.length > 0 && !busy) {
			const next = pendingSystemRef.current.shift();
			if (next?.trim()) {
				submit(next, undefined, true);
			}
		}
		return busy;
	};

	const submit = (
		text: string,
		effortOverride?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode",
		internalSystem = false,
	) => {
		if (!text.trim()) return;
		if (!internalSystem) notifySessionActivity("user");
		// A submission must never leave a late transcript in a different turn.
		if (pttCtl.isBusy()) pttCancelRecording();
		markActivity();
		completionVerdict = ""; // a new turn supersedes the last verdict badge
		turnSummary = null; // ...and the closing line of the previous turn
		copyHint = ""; // a new turn supersedes the transient copy toast
		// Bang command (! or !cmd): hand the TTY to a shell, do NOT treat it
		// as a chat message or record it in history (interactive shell behavior).
		if (!internalSystem && text.startsWith("!")) {
			void delegateTerminal(text.length > 1 ? text.slice(1) : undefined);
			return;
		}
		// Persist the prompt to disk (best-effort), mirroring TUI1's onSubmit so
		// up/down recall and Ctrl+R survive a restart. Consecutive dups are
		// skipped inside appendHistory.
		if (!internalSystem) appendHistory(text);
		// Keep the in-memory history in sync so Ctrl+R immediately sees newly
		// submitted prompts (same mirror TUI1 keeps in historyRef). Disk caps
		// at 1000 entries; mirror that bound here.
		if (!internalSystem && input.history[input.history.length - 1] !== text) {
			input.history = [...input.history, text].slice(-1000);
		}
		// Busy: do not lose the message the user typed. The old TUI puts it in
		// the pendingRef queue and drains the FIFO when the turn ends. tui2
		// follows the same behavior: slash commands are processed synchronously
		// on submit, plain messages join the queue and drain at turn end.
		const liveSlash = /^\/\S/.test(text);
		if (busy && internalSystem) {
			pendingSystemRef.current.push(text);
			// Engine drains pendingSystemRef and persists once via context_message in exact wire order;
			// writing to disk here too created duplicate out-of-order system entries that broke the KV prefix.
			turnState.apply({ type: "system", content: text.slice(0, 120_000), isError: false });
			steeringAcRef.current.abort();
			requestRender();
			return;
		}
		if (busy && isCompactCommand(text)) {
			const queuedCompact = queueCompactWhileBusy(pendingRef.current, text);
			queued = pendingRef.current;
			input.text = "";
			input.cursor = 0;
			turnState.apply({ type: "system", content: queuedCompact.message, isError: false });
			requestRender();
			return;
		}
		if (busy && !liveSlash) {
			const queuedChars = queued.reduce((total, message) => total + message.length, 0);
			if (
				queued.length >= MAX_QUEUED_MESSAGES ||
				queuedChars + text.length > MAX_QUEUED_CHARS
			) {
				turnState.apply({
					type: "system",
					content: "Deferred-message queue is full; wait for the current turn or press Esc before submitting more.",
					isError: true,
				});
			} else {
				pendingRef.current.push(text);
				queued = pendingRef.current;
				// The message left the input: it now lives in the queue and is
				// shown on the rail (↳ •). Leaving it in the input made the send
				// look like a no-op (grey, "not sent").
				input.text = "";
				input.cursor = 0;
				// Make the queued prompt visible to the next provider call now;
				// tool execution remains cooperative and is never killed here.
				steeringAcRef.current.abort();
				// A queued user message must never be held hostage by a long-running
				// tool: detach every still-running backgroundable call (Bash, Monitor)
				// so the turn stops waiting on it and the model can answer promptly.
				// requestBackground is a no-op for ids that are not backgroundable.
				for (const e of toolOverlay.entries) {
					if (e.status === "live") requestBackground(e.id);
				}
			}
			requestRender();
			return;
		}
		if (!internalSystem && loopCtl.armedFlag() && !text.startsWith("/")) {
			// TUI1 parity (4c076d80): gate the autonomous loop behind a one-line
			// approval so a stray prompt can never start a goal-locked loop on
			// its own. The panel is armed-off while open; the resolve re-arms
			// unless the loop actually starts.
			const goal = text.trim();
			loopCtl.setArmedFlag(false);
			onQuestion({
				question: "Start autonomous loop on this goal?",
				header: "autonomous",
				options: [
					{
						label: "Start loop",
						description:
							goal.length > 120 ? `${goal.slice(0, 120)}…` : goal,
					},
					{
						label: "Run once, no loop",
						description:
							"Answer this as a normal turn, then idle. Auto mode stays armed.",
					},
					{
						label: "Cancel",
						description:
							"Drop this message and keep auto mode armed for another goal.",
					},
				],
				multiSelect: false,
				skipReview: true,
				resolve: (labels) => {
					const pick = labels[0];
					if (!pick) {
						loopCtl.setArmedFlag(true); // Esc/empty: cancel, stay armed
						return;
					}
					if (pick === "Start loop") {
						// startAutonomousLoop submits the goal-pinned prompt itself.
						loopCtl.startAutonomousLoop(goal);
						return;
					}
					if (pick === "Run once, no loop") {
						submit(goal);
						loopCtl.setArmedFlag(true); // stay armed for the next goal
						return;
					}
					loopCtl.setArmedFlag(true); // Cancel: drop the message, stay armed
				},
			});
			return;
		}
		if (!internalSystem) loopCtl.unpauseOnPlainMessage(text);
		if (!internalSystem && overlays.pendingScheduleWhen) {
			const when = overlays.pendingScheduleWhen;
			overlays.pendingScheduleWhen = null;
			if (!text.startsWith("/")) {
				submit(`/schedule ${when} ${text.trim()}`);
				return;
			}
		}
		if (!internalSystem) voiceSpeaker.stop();
		// Slash commands: handle /preview before slash-dispatch so every submit
		// path opens the live report panel instead of returning "Unknown command".
		if (!internalSystem && reportPanel.command(text)) return;
		// Slash commands: dispatch locally first; prompt commands expand to a
		// model turn, local commands print their result directly.
		if (!internalSystem && text.startsWith("/")) {
			const handled = dispatchTuiSlashCommand(text, {
				...overlays.accessors,
				runtime,
				turnState,
				loopCtl,
				modelCtl,
				sessionCtl,
				sessionBrowser,
				editState,
				themeNames: () => themeResolver.themeNames(),
				loadedThemeName: prefs.getThemeName,
				getEffort: () => effort,
				getMouseMode: prefs.getMouseMode,
				applyMouseMode,
				applyTheme,
				sessionId: () => runTurnDeps.sessionRef.current.id,
				isBusy: () => busy,
				setBusy: (nextBusy, startMs) => {
					busy = nextBusy;
					if (startMs !== undefined) turnStartMs = startMs;
				},
				isPttBusy: () => pttCtl.isBusy(),
				pttCancelRecording,
				submit,
				delegateTerminal: (cmd) => delegateTerminal(cmd),
				startBtw,
				runManualCompact,
				runRecap,
				openSwarmInspector,
				openSessionPicker,
				loadSessionPickerDetail,
				loadSessionDetail,
				openInsights,
				refreshWirePresence: () => wirePresencePoller.refresh(),
				getWireAgents: () => wireAgents,
				getWireDockOpen: () => wireDockOpen,
				setWireDockOpen: (open) => {
					wireDockOpen = open;
				},
				setHoveredWirePeerId: (id) => {
					hoveredWirePeerId = id;
				},
				getSessionTabsOpen: () => sessionTabsOpen,
				setSessionTabsOpen: (open) => {
					sessionTabsOpen = open;
				},
				setHoveredSessionTabId: (id) => {
					hoveredSessionTabId = id;
				},
				setLastSessionTabsHitMap: (map) => {
					lastSessionTabsHitMap = map;
				},
				getVimEnabled: () => vimEnabled,
				setVimEnabled: (enabled) => {
					vimEnabled = enabled;
				},
				getVoiceInputEnabled: () => voiceInputEnabled,
				setVoiceInputEnabled: (enabled) => {
					voiceInputEnabled = enabled;
				},
				getLoraBridge: () => loraBridge,
				setLoraBridge: (bridge) => {
					loraBridge = bridge;
				},
				setLoraPending: (pending) => {
					loraPending = pending;
				},
				voiceOutRef,
				getVoiceOutputVoice: () => voiceSpeaker.getVoice(),
				setVoiceOutput: ({ enabled, voiceId, persona }) => {
					voiceOutRef.current = enabled;
					if (voiceId) voiceSpeaker.setVoice(voiceId);
					runTurnDeps.systemPromptRef.current = applyVoicePersona(
						runTurnDeps.systemPromptRef.current,
						enabled ? (persona ?? null) : null,
					);
				},
				stopVoicePlayback: () => voiceSpeaker.stop(),
				speakVoiceGreeting: (greeting: string) => {
					if (voiceOutRef.current) void voiceSpeaker.speak(greeting);
				},
				requestRender,
			});
			if (handled) return;
		}
		const attachments = internalSystem ? [] : attachmentMetadata();
		const prepared = prepareTurnSubmission({
			text,
			internalSystem,
			model: runTurnDeps.modelRef.current,
			images: attachedImages,
			videos: attachedVideos,
		});
		if (!internalSystem) {
			attachedImages = [];
			attachedVideos = [];
		}
		if (prepared.visionWarning) {
			turnState.apply({
				type: "system",
				content: prepared.visionWarning,
				isError: false,
			});
		}
		const { sentText, turnImages } = prepared;
		// A new user turn starts a fresh tool batch: drop the previous turn's
		// completed entries (and any pending clear timer) so stale output never
		// sits beside the new turn's tools.
		toolOverlayCtl.clearBatch();
		clearTodosIfAllDone();
		turnState.unpinCompletedPlan();
		cacheKeepalive?.disarm();
		busy = true;
		turnStartMs = Date.now();
		turnState.apply(internalSystem
			? { type: "system", content: text.slice(0, 120_000), isError: false }
			: { type: "user", content: text, attachments });
		requestRender();
		void runTurn(
			runTurnDeps,
			sentText,
			turnImages.length > 0 ? turnImages : undefined,
			effortOverride,
			internalSystem,
		).finally(() =>
			finalizeTurn({
				setBusy: (value) => {
					busy = value;
				},
				isBusy: () => busy,
				getTurnStartMs: () => turnStartMs,
				getTurnClosed: () => turnClosed,
				setTurnClosed: (facts) => {
					turnClosed = facts;
				},
				getTurnErrored: () => turnErrored,
				setTurnErrored: (errored) => {
					turnErrored = errored;
				},
				setTurnSummary: (summary) => {
					turnSummary = summary;
				},
				getLoraPending: () => loraPending,
				setLoraPending: (pending) => {
					loraPending = pending;
				},
				getSessionId: () => runTurnDeps.sessionRef.current.id,
				turnState,
				drainQueued,
				drainPendingSystem,
				getQueuedLength: () => queued.length,
				dispatchContinuation: () => loopCtl.dispatchContinuation(),
				armCacheKeepalive: () => cacheKeepalive?.arm(),
				requestRender,
			}),
		);
	};

	const peerComposer = createPeerComposer({
		cwd: runtime.ctx.cwd,
		peerChannelHome,
		pollNow: () => peerPollers.pollNow(),
		getChannels: () => peerChannels,
		setChannels: (peers) => {
			peerChannels = peers;
		},
		getTarget: () => peerTarget,
		setTarget: (peer) => {
			peerTarget = peer;
		},
		attachmentMetadata,
		clearAttachments: () => {
			attachedImages = [];
			attachedVideos = [];
		},
		turnState,
		requestRender,
		appendHistory,
		input,
		submit,
	});

	const loopCtl = createLoopController({
		runtime,
		turnState,
		runTurnDeps,
		isBusy: () => busy,
		hasQueuedWork: () => queued.length > 0 || pendingRef.current.length > 0,
		setBusy: (value: boolean) => {
			busy = value;
		},
		setTurnStartMs: (value: number) => {
			turnStartMs = value;
		},
		submit,
		requestRender,
		drainQueued,
		installCompactedSession,
	});
	let wireInboundQueue: Promise<void> = Promise.resolve();
	setWireInboundHandler((incoming: WireMessage) => {
  if (isWireAcknowledgement(incoming)) return;
  const route = incoming.id ? `use WireSend ${JSON.stringify({ to: incoming.from, msgType: "reply", replyTo: incoming.id, message: "<your answer>" })}` : `use WireSend to ${incoming.from}`;
  const senderName = wirePeerNameAsync(incoming.from);
  wireInboundQueue = wireInboundQueue.then(async () => {
  const name = await senderName;
  const content = formatWireMessage(name ? { ...incoming, from: `${name} (${incoming.from})` } : incoming) + "\nText you write in this session does not reach the sender. "
   + (incoming.kind === "reply" ? `This answers your earlier message; respond only if it asks you something, and then ${route}.` : `To answer, ${route}.`)
   + " This message was delivered directly; do not read an inbox.";
  // Every inbound message wakes the session, whatever its kind. Busy turns use
  // the same system steering path as other live inputs; no Wire FIFO or inbox read is used.
  notifySessionActivity("peer");
  submit(content, undefined, true);
  }).catch(() => {});
 });
 setWireWakeHandler(null);
	setScheduleFireListener((ev) => {
		submit(formatScheduleFireReminder(ev), undefined, true);
	});
	setScheduleChangeListener(() => {
		requestRender();
	});
	setBackgroundExitListener((info: BgExitInfo) => {
		notifySessionActivity("background");
		const status = info.exitCode === 0 ? "completed successfully" : info.exitCode !== null ? `exited with code ${info.exitCode}` : info.exitSignal ? `killed by ${info.exitSignal}` : "ended";
		const duration = Math.round(info.durationMs / 1000);
		const stripVt = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
		const outText = info.stdout ? stripVt(info.stdout) : "";
		const errText = info.stderr ? stripVt(info.stderr) : "";
		const sections: string[] = [];
		if (outText) sections.push(`stdout:\n${outText}`);
		if (errText) sections.push(`stderr:\n${errText}`);
		const body = sections.length > 0 ? `\n${sections.join("\n\n")}` : "\n(no output)";
		const truncNote = info.outputTruncated
			? `\n(Output truncated; call BashOutput with bash_id="${info.id}" only if you need earlier lines.)`
			: "";
		submit(`<system-reminder>Background process ${info.id}${info.label ? ` (${info.label})` : ""} ${status} after ${duration}s. Command: ${info.command.slice(0, 200)}.${body}${truncNote}</system-reminder>`, undefined, true);
	});
	runtime.bgSubagentCompleteRef.current = (info) => {
		notifySessionActivity("background");
		const status = info.isError ? "failed" : "completed";
		const preview = info.content.length > 6_000 ? `${info.content.slice(0, 6_000)}\n…(truncated; use Read("agent://${info.agentId}") for full output)` : info.content;
		submit(`<system-reminder>Background sub-agent ${info.agentId} (${info.type}: ${info.task.slice(0, 120)}) ${status}.\n\n${preview}\n\nUse SendMessage({ agent_id: "${info.agentId}", prompt }) if you need follow-up work.</system-reminder>`, undefined, true);
	};
	// Non-blocking background GC of stale temporary project dirs (>24h) and expired sub-agent snapshots (>7d).
	void import("../session/jsonl-store.ts")
		.then(({ pruneTemporaryProjectDirs }) => pruneTemporaryProjectDirs(undefined, { maxDelete: 250 }))
		.catch(() => {});
	void import("../agent/subagent.ts")
		.then(({ pruneExpiredSubagentSessions }) => pruneExpiredSubagentSessions(undefined, { maxDelete: 250 }))
		.catch(() => {});

	// Wire is network-on by default so a peer message can arrive and be handled
	// with zero setup; retry in the background until live (opt-out: SVELKA_WIRE_AUTOLISTEN=0).
	const wireAutoListenCtl = startWireAutoListen({
		getCwd: () => runtime.ctx.cwd,
		getSessionId: () => runTurnDeps.sessionRef.current.id,
	});

	const overlayCtl = createOverlayKeyHandler({
		...overlays.accessors,
		runPanelModelTest,
		refreshPanelOllama: (p) => refreshOllamaModels(p),
		resolveSessionConflict,
		setInputText: (text) => {
			input.text = text;
		},
		setInputCursor: (pos) => {
			input.cursor = pos;
		},
		clearPasteChips: composerInput.clearPasteChips,
		getInputHistory: () => input.history,
		runModelPickTest,
		handleQuestionAction,
		loadSessionPickerDetail,
		onSessionPickerTabChange: (sp) => {
			startSessionPickerTabIndex(sp, sessionBrowser);
		},
		importExternalSession: (source, id) => {
			activateExternalSession(source, id);
		},
		loadSessionDetail,
		diffViewerMax,
		insightsPanelMax: activeInsightsPanelMax,
		deleteSession,
		listSessions: listSessionsWithTitles,
		getCwd: () => runtime.ctx.cwd,
		spawnSync,
		requestRender,
	});

	const submitCtl = createSubmitHandler({
		...overlays.accessors,
		startPanelPull: (p) => startOllamaPull(p),
		resolveSessionConflict,
		getInputText: () => input.text,
		setInputText: (text) => {
			input.text = text;
		},
		setInputCursor: (pos) => {
			input.cursor = pos;
		},
		getPasteChips: composerInput.getPasteChips,
		setPasteChips: composerInput.setPasteChips,
		getInputLimitWarned: composerInput.getInputLimitWarned,
		setInputLimitWarned: composerInput.setInputLimitWarned,
		setTranscriptScroll,
		applyModel,
		applyEffort,
		applyTheme,
		submit: (text) => {
			if (!reportPanel.command(text)) peerComposer.submitComposer(text);
		},
		handleQuestionAction,
		deleteSession,
		renameSession: (id, title, cwd) => {
			const saved = setSessionTitle(cwd, id, title);
			if (runTurnDeps.sessionRef.current.id === id) {
				try { configureWireIdentityContext({ cwd, name: saved }); } catch { /* best effort */ }
			}
			sessionTabsCache = sessionTabsCache.map((t) =>
				t.id === id ? { ...t, title: saved || "New session" } : t,
			);
			return saved;
		},
		resumeSession: (id, cwd) => {
			activateSession(id, cwd);
		},
		importExternalSession: (source, id) => {
			activateExternalSession(source, id);
		},
		loadSessionPickerDetail,
		listSessions: listSessionsWithTitles,
		getCwd: () => runtime.ctx.cwd,
		requestRender,
	});

	const applyAction = (action: CoreAction) => {
		if (action.type !== "esc-press") {
			composerInput.resetEsc();
		}
		switch (action.type) {
		case "insert":
			composerInput.insert(action.text);
			break;
		case "submit":
			if (
				handleSwarmSubmit({
					getCwd: () => runtime.ctx.cwd,
					getOwnerId: inspectorOwnerId,
					getSwarmInspector: overlays.accessors.getSwarmInspector,
					inspectorSessions,
					inspectorDetail,
					getFleetFocus: () => fleetFocus,
					getFleetGroups: () => fleetStore.groups,
					isComposerEmpty: () => input.text.trim().length === 0,
					hasAnyOverlayOpen: () => overlays.hasAnyOpen({ excludeSwarmInspector: true }),
					openSwarmWorkerView,
					requestRender,
				})
			) {
				break;
			}
			submitCtl();
			break;
			case "menu-complete":
			case "menu-prev":
			case "menu-next":
			case "menu-submit": {
				applyComposerMenuAction(action.type, {
					getInput: () => input,
					commandNames,
					listDir,
					getMenuIdx: () => menuIdx,
					setMenuIdx: (idx) => {
						menuIdx = idx;
					},
					submit,
				});
				break;
			}
			case "cursor-left":
				composerInput.moveCursor("left");
				break;
			case "cursor-right":
				composerInput.moveCursor("right");
				break;
			case "cursor-home":
				composerInput.cursorHome();
				break;
			case "cursor-end":
				composerInput.cursorEnd();
				break;
			case "select-extend":
				composerInput.extendSelection(action.dir);
				break;
			case "delete-before": {
				composerInput.resetEsc();
				const selAnchor = composerInput.getSelAnchor();
				if (selAnchor !== null) {
					const selStart = Math.min(selAnchor, input.cursor);
					const selEnd = Math.max(selAnchor, input.cursor);
					input.text =
						input.text.slice(0, selStart) + input.text.slice(selEnd);
					input.cursor = selStart;
					composerInput.setPasteChips(shiftPasteChips(composerInput.getPasteChips(), selStart, selEnd, 0));
					composerInput.clearSelection();
					composerInput.setInputLimitWarned(false);
				} else if (input.cursor > 0) {
					const delStart = input.cursor - 1;
					input.text =
						input.text.slice(0, delStart) + input.text.slice(input.cursor);
					input.cursor -= 1;
					composerInput.setPasteChips(shiftPasteChips(composerInput.getPasteChips(), delStart, delStart + 1, 0));
					composerInput.setInputLimitWarned(false);
				}
				break;
			}
			case "delete-after":
				if (input.cursor < input.text.length) {
					input.text =
						input.text.slice(0, input.cursor) + input.text.slice(input.cursor + 1);
					composerInput.setPasteChips(shiftPasteChips(composerInput.getPasteChips(), input.cursor, input.cursor + 1, 0));
					composerInput.setInputLimitWarned(false);
				}
				break;
			case "history-prev":
			case "history-next": {
				const dir = action.type === "history-prev" ? "prev" : "next";
				const handledByOverlay = handleOverlayHistoryNav(dir, {
					...overlays.accessors,
					handleQuestionAction,
					loadSessionPickerDetail,
					inspectorRowCount,
					loadSessionDetail,
					getInsightsPanelMax: activeInsightsPanelMax,
				});
				if (!handledByOverlay) {
					composerInput.stepHistory(dir);
				}
				break;
			}
			case "esc-press":
				composerInput.escPress();
				break;
			case "ctrl-c": {
				cleanup();
				runtime.shutdown();
				process.exit(0);
				break;
			}
			case "interrupt": {
				const handledByOverlay = handleOverlayInterrupt({
					...overlays.accessors,
					turnState,
					resolveSessionConflictCancel: () => resolveSessionConflict("cancel"),
					loadSessionPickerDetail,
					closeSwarmInspector,
					handleQuestionAction,
				});
				if (!handledByOverlay && busy) {
					if (loopCtl.activeGoal()) loopCtl.setGoalPaused(true);
					turnAcRef.current?.abort();
				}
				break;
			}
			case "overlay-key":
				if (
					handleSwarmInspectorOverlayKey(action.key, {
						getSwarmInspector: overlays.accessors.getSwarmInspector,
						inspectorSessions,
						inspectorDetail,
						closeSwarmInspector,
						requestRender,
					})
				) {
					break;
				}
				overlayCtl(action);
				break;
			case "cycle-permission": {
				setModeOverride(nextTuiPermissionMode(permissionMode));
				requestRender();
				break;
			}
			case "quit":
				cleanup();
				runtime.shutdown();
				process.exit(0);
				break;
			case "clear":
				turnState.apply({ type: "system", content: "", isError: false });
				break;
			case "paste":
				composerInput.paste(action.text);
				break;
			case "vim-mode":
			case "vim-motion":
			case "vim-operator":
			case "vim-undo":
			case "vim-redo":
			case "delete-word":
			case "kill-to-start":
			case "kill-to-end":
			case "yank":
			case "word-jump": {
				applyComposerVimAction(action, {
					getInput: () => input,
					editState,
					getPasteChips: composerInput.getPasteChips,
					setPasteChips: composerInput.setPasteChips,
					clearSelection: composerInput.clearSelection,
				});
				break;
			}

			case "fold-thinking":
				turnState.toggleCollapsed("thinking");
				break;
			case "fold-tools":
				toggleVisibleTools();
				break;
			case "toggle-full-transcript": {
				const shown = showAllTranscript;
				showAllTranscript = !shown;
				turnState.setShowAll(!shown);
				transcriptScroll = 0;
				unseenBaseline = null;
				requestRender();
				break;
			}
			case "toggle-tool-overlay": {
				if (toolOverlay.entries.length > 0) {
					toolOverlay.visible = !toolOverlay.visible;
					requestRender();
				} else {
					toggleVisibleTools();
				}
				break;
			}
			case "background-live-tool": {
				const live = [...toolOverlay.entries].reverse().find((e) => e.status === "live" && (e.name === "Bash" || e.name === "Monitor"));
				if (live && requestBackground(live.id)) {
					showCopyHint("→ sent to background", 1500);
				}
				break;
			}
			case "toggle-wire-dock": {
				wireDockOpen = !wireDockOpen;
				if (wireDockOpen) wirePresencePoller.refresh();
				else hoveredWirePeerId = null;
				requestRender();
				break;
			}
			case "toggle-session-tabs": {
				sessionTabsOpen = !sessionTabsOpen;
				if (!sessionTabsOpen) {
					hoveredSessionTabId = null;
					lastSessionTabsHitMap = null;
				}
				requestRender();
				break;
			}
			case "open-swarm-inspector": {
				if (overlays.swarmInspector) {
					closeSwarmInspector();
				} else {
					openSwarmInspector({ preferActive: true });
				}
				break;
			}
			case "open-resume-picker": {
				if (overlays.sessionPicker) {
					overlays.sessionPicker = null;
					requestRender();
				} else {
					openSessionPicker();
				}
				break;
			}
			case "reverse-search":
				if (input.history.length === 0) break;
				overlays.reverseSearch = {
					query: "",
					results: input.history.slice().reverse(),
					selected: 0,
				};
				break;
			case "scroll": {
				const delta = action.paged
					? pageStep(process.stdout.rows ?? 24)
					: action.delta || 3;
				const scrollChange = action.dir === "up" ? delta : -delta;
				setTranscriptScroll(transcriptScroll + scrollChange);
				mouseDrag = markDragMoved(mouseDrag);
				requestRender();
				break;
			}
			case "scroll-to-bottom":
				setTranscriptScroll(0);
				requestRender();
				break;
			case "scroll-to-top":
				setTranscriptScroll(lastMaxScroll);
				requestRender();
				break;
			case "ptt-start":
				pttStart();
				break;
			case "ptt-end":
				pttEnd();
				break;
			case "noop":
				break;
		}
		attachComposerPaths();
		reconcileAttachments();
		requestRender();
	};

	const stdinRouter = createStdinKeyRouter({
		setInputFrame: frameCtl.setInputFrame,
		isBusy: () => busy,
		abortTurn: () => {
			voiceSpeaker.stop();
			turnAcRef.current?.abort();
		},
		markActivity,
		handleMouse,
		handleVoiceKey: (key) =>
			(!overlays.hasAnyOpen() && reportPanel.key(key)) || pttCtl.handleVoiceKey(key),
		hasAnyOverlay: () => overlays.hasAnyOpen(),
		isInputEmpty: () => input.text.length === 0,
		isVimEnabled: () => vimEnabled,
		getVimMode: () => editState.vimMode,
		isMenuOpen: isAutocompleteMenuOpen,
		onAction: (action) => applyAction(action),
		requestRender,
	});
	process.stdin.on("data", (chunk: Buffer) => stdinRouter.onData(chunk));

	const enterSeq = mouseEnterSequence(prefs.getMouseMode());
	const exitSeq = mouseExitSequence();
	const PASTE_MODE_ENTER = "\x1b[?2004h";
	const PASTE_MODE_EXIT = "\x1b[?2004l";
	let cleanedUp = false;

	const cleanup = () => {
		if (cleanedUp) return;
		cleanedUp = true;
		try {
			setSessionClosedAt(runTurnDeps.sessionRef.current.id, runtime.ctx.cwd, Date.now());
			releaseSessionLease(runtime.ctx.cwd, runTurnDeps.sessionRef.current.id);
		} catch {
			/* best-effort close metadata */
		}
		voiceSpeaker.stop();
		loraBridge?.stop();
		loraBridge = null;
		process.off("unhandledRejection", onUnhandledRejection);
		process.stdout.off("resize", onResize);
		peerPollers.stop();
		wirePresencePoller.stop();
		wireAutoListenCtl.dispose();
		scrollLayoutCtl.dispose();
		if (customStatusTimer) {
			clearInterval(customStatusTimer);
			customStatusTimer = null;
		}
		awayRecapCtl.dispose();
		prefs.dispose();
		if (copyHintTimer) {
			clearTimeout(copyHintTimer);
			copyHintTimer = null;
		}
		modeUnsubscribe();
		stdinRouter.dispose();
		fleetBridge.dispose();
		runtime.zeusProgressRef.current = undefined;
		overlays.dispose();
		pttCtl.dispose();
		cacheKeepalive?.dispose();
		cacheKeepalive = null;
		loopCtl.dispose();
		setScheduleFireListener(null);
		setScheduleChangeListener(null);
		clearAllSchedules();
		setBackgroundExitListener(null);
		setWireInboundHandler(null);
		setWireWakeHandler(null);
		stopWireListener();
		killAllBackground();
		try {
			writeSync(process.stdout.fd, exitSeq + PASTE_MODE_EXIT);
		} catch {
			process.stderr.write(exitSeq + PASTE_MODE_EXIT);
		}
		runtime.ctx.preview = undefined;
		reportPanel.dispose();
		frameCtl.dispose();
	};

	// /terminal and !bang: hand the TTY over to a real shell (Nakata interactive mode).
	const delegateTerminal = (command?: string): Promise<void> =>
		delegateTerminalSession(command, {
			enterSeq: mouseEnterSequence(prefs.getMouseMode()),
			exitSeq,
			pasteModeEnter: PASTE_MODE_ENTER,
			pasteModeExit: PASTE_MODE_EXIT,
			setTerminalSuspended: frameCtl.setTerminalSuspended,
			requestRender,
		});

	process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdout.write(PASTE_MODE_ENTER + enterSeq);
	requestRender();
	cacheKeepalive?.arm();

	// Must stay a persistent listener: aborting an in-flight turn on the first
	// Ctrl+C must not consume the handler, or the second Ctrl+C can never exit.
	process.on("SIGINT", () => {
		if (busy) turnAcRef.current?.abort();
		else {
			cleanup();
			runtime.shutdown();
			process.exit(0);
		}
	});
	process.once("SIGTERM", () => {
		cleanup();
		runtime.shutdown();
		process.exit(0);
	});
	// The terminal window/connection died (ssh drop, Terminal.app close):
	// without this handler the process dies without writing closedAt, so the
	// session sinks in the resume list below stale-but-tidy sessions.
	process.once("SIGHUP", () => {
		cleanup();
		runtime.shutdown();
		process.exit(0);
	});
	// The controlling terminal closed (stdin EOF): without a handler the TUI
	// stays alive in raw mode forever as a detached orphan, keeping its wire
	// listener (and the wrapper's restart loop) alive and accumulating stale
	// processes. EOF on stdin means the human is gone — tear down and exit
	// exactly like a graceful shutdown so every child dies with it.
	process.stdin.on("end", () => {
		cleanup();
		runtime.shutdown();
		process.exit(0);
	});

	await new Promise<void>((resolve) => {
		process.once("exit", () => {
			cleanup();
			runtime.shutdown();
			resolve();
		});
	});
}
