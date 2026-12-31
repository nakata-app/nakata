import { cronPromptPreview, formatCronJob, formatSchedule, lastRunSummary, scheduleAction, scheduleState } from "./schedule-view.js";
import { appAlert, appConfirm, appPrompt } from "./app-dialog.js";
import { createOrb } from "./bot-orb.js";
import { varyMood } from "./mascot-mood.js";
import { createStreamingMarkdown, isOpenableUrl, renderMarkdown } from "./markdown.js";
import { signatureShellGroups } from "./signature-step-groups.js";
import { createSessionRunner, shouldSubmit } from "./ide-client.js";
import { createRunState, reduceRunEvent } from "./run-state.js";
import { setupMultiAgentStudio } from "./multi-agent-ui.js";
import { setupSwarmStudio } from "./swarm-ui.js";
import { setupFocusLayout } from "./focus-layout.js";
import { setupInterfaceMode } from "./interface-mode.js";
import { feedbackButtons } from "./message-feedback.js";
import { MODELS } from "./model-catalog.js";
import { applyI18n, resolveLanguage, setLanguage, t as i18n } from "./i18n.js";
import { askFromEvent, answersFor, keyAction, togglePick, parsePermission, withOwnAnswer } from "./ask-card.js";
import { parseTranscript, readableTitle } from "./sessions-ui.js";
import { clampLeftWidth, clampRailWidth, clampWebRailWidth, WEB_RAIL_MIN, clampTermHeight } from "./layout.js";
import {
	activateThread,
	addThread,
	clearQueue,
	createThreads,
	dequeuePrompt,
	enqueuePrompt,
	nextThreadId,
	queueOf,
	removeQueuedPrompt,
	removeThread,
	updateThread,
} from "./threads.js";
import { createAnsiTerminal } from "./ansi.js";
import { createPalette, filterPalette } from "./palette.js";
import {
	addArtifact,
	addLinks,
	artifactName,
	extractLinks,
	extractToolFilePath,
	filterArtifacts,
	imageMime,
	isImagePath,
	extractSavedImagePaths,
} from "./artifacts.js";
import { unifiedDiffWithSummary } from "./diff.js";
import { editDiff, isEditTool } from "./edit-diff.js";
import {
	activityState,
	editDelta,
	normalizeError,
	liveHeadline,
	errorKind,
	errorLabel,
	STOPPED_BY_USER,
	stepIconKind,
	stepSentence,
	toolLine,
	toolResultSummary,
	toolTarget,
	isDeniedResult,
} from "./tool-feed.js";
import {
	createReviewState,
	reviewAccept,
	reviewAfter,
	reviewBefore,
	reviewReject,
	reviewUndo,
	reviewable,
} from "./review.js";
import { setupSessionsPanel } from "./sessions-panel.js";
import { setupRailPanes } from "./rail-panes.js";
import { setupExplorerEditor } from "./explorer-editor.js";
import { setupComposerMedia } from "./composer-media.js";
import { NAKATA_ORB_COLOR, botRunProfile, exprForTool, setupBotsUi, turnFace } from "./bots-ui.js";
import { editLanded, postHookFlagged, setupSettingsChrome } from "./settings-chrome.js";

setupFocusLayout();
// Interface presentation is independent of chat, source and Swarm state.
setupInterfaceMode();
const invoke = window.__TAURI__.core.invoke;
// Tauri's event.listen resolves asynchronously to the unlisten function; the
// runner needs a synchronous handle, so return one that delegates as soon as
// the real teardown is ready (idempotent, safe if the run already ended).
const listenEvents = (channel, callback) => {
	const api = window.__TAURI__.event;
	if (!api) return () => {};
	let unlisten = () => {};
	// api.listen resolves asynchronously; expose a `ready` promise so the
	// runner can await the registration BEFORE invoking. Without this, a
	// fast-failing run (e.g. an instant provider 429) can emit its events
	// before the listener is live and the UI silently loses them.
	const ready = api.listen(channel, callback).then((fn) => {
		unlisten = fn;
	});
	const dispose = () => unlisten();
	dispose.ready = ready;
	return dispose;
};
// Per-thread session runners: each conversation tab gets its own runner so
// several CLI children can stream concurrently. Events are correlated by a
// frontend-generated run id passed to Rust (request_id), so a stream can
// never attach to the wrong tab.
const runners = new Map(); // threadId -> createSessionRunner instance

/** The runner bound to a thread; lazily created so fresh tabs start empty. */
function runnerOf(threadId) {
	let r = runners.get(threadId);
	if (!r) {
		r = createSessionRunner(invoke, listenEvents);
		runners.set(threadId, r);
	}
	return r;
}

/** Same lookup without creating one (read-only checks). */
function runnerById(threadId) {
	return runners.get(threadId) ?? null;
}

/** The visible tab's runner; composer-level actions act on it. */
function activeRunner() {
	return runnerOf(activeThreadId);
}

/** Correlation id -> owning thread id, for exact event routing. */
const runOwners = new Map();
/**
 * Per run: `steered` contents applied so far, by the event (`fromEvents`) or
 * by the run result (`fromResult`), so whichever arrives second is a no-op
 * (see reconcileSteered).
 */
const steeredSeen = new Map();
function steeredFor(runId) {
	let entry = steeredSeen.get(runId);
	if (!entry) {
		entry = { fromEvents: [], fromResult: [] };
		steeredSeen.set(runId, entry);
	}
	return entry;
}

let requestCounter = 0;
/** Unique per-run correlation id shared with the Rust side. */
function nextRequestId() {
	requestCounter += 1;
	return `ui-${Date.now().toString(36)}-${requestCounter}`;
}

/**
 * Working directory for a thread's runs: an isolated worktree checkout when
 * the tab was opened with one, the workspace root otherwise. A bound
 * thread's cwd never changes after creation.
 */
function worktreeCwdFor(threadId) {
	return threads.tabs.find((t) => t.id === threadId)?.worktreePath ?? null;
}

/** Where a thread's agent reads and writes files: its worktree, else the
 *  workspace. Everything that inspects or reverts the agent's edits uses this. */
// A thread belongs to the project it first ran (or was resumed) in. Switching
// projects must not move an open conversation: its --resume session, diffs
// and file reads all live in that project.
function agentCwdFor(threadId) {
	return worktreeCwdFor(threadId) ?? threads.tabs.find((t) => t.id === threadId)?.cwd ?? workspaceCwd();
}
function pinThreadCwd(threadId) {
	const tab = threads.tabs.find((t) => t.id === threadId);
	if (tab && !tab.cwd) threads = updateThread(threads, threadId, { cwd: workspaceCwd() });
	if (tab && !tab.scope) threads = updateThread(threads, threadId, { scope: currentScope() });
}
// Chat mode keeps its sessions in its own folder, so a conversation started
// in one mode cannot be continued in the other ("no session … for this
// directory"). Switching modes on such a thread opens a fresh one instead.
function currentScope() {
	return permissionMode.value === "chat" ? "chat" : "work";
}

const form = document.querySelector("#prompt-form");
const input = document.querySelector("#prompt-input");
const attachInput = document.querySelector("#attach-input");
const referenceInput = document.querySelector("#reference-input");
const suggestionPills = document.querySelector("#suggestion-pills");
const composerStatus = document.querySelector("#composer-status");
const askCard = document.querySelector("#ask-card");
const askHead = document.querySelector("#ask-head");
const askQuestion = document.querySelector("#ask-q");
const askOptions = document.querySelector("#ask-opts");
const askHint = document.querySelector("#ask-hint");
const askSubmit = document.querySelector("#ask-submit");
const askDismiss = document.querySelector("#ask-dismiss");
const messages = document.querySelector("#messages");
// Links in rendered assistant markdown: only http(s) leaves the app, through
// the same `open_url` command (validated again in Rust) the artifact links use.
messages.addEventListener("click", (event) => {
	const link = event.target instanceof Element ? event.target.closest(".md-link") : null;
	if (!link) return;
	event.preventDefault();
	const href = link.dataset.href ?? "";
	if (isOpenableUrl(href)) void openUrl(href);
});
const intro = document.querySelector("#intro");
const threadTabs = document.querySelector("#thread-tabs");
const ledgerItems = document.querySelector("#ledger-items");
const sendButton = document.querySelector("#send-button");
const stopButton = document.querySelector("#stop-button");
// Exactly one primary action is visible, including while switching threads.
function syncComposerAction() {
	const running = runningThreads.has(activeThreadId);
	sendButton.hidden = running;
	stopButton.hidden = !running;
	sendButton.disabled = running && !document.documentElement.classList.contains("minimal");
}

const newThreadButton = document.querySelector("#new-thread");
const newThreadWorktreeButton = document.querySelector("#new-thread-worktree");
const workspace = document.querySelector("#workspace");
const settingsWorkspace = document.querySelector("#settings-workspace");
const settingsTheme = document.querySelector("#settings-theme");
const settingsBin = document.querySelector("#settings-bin");
const permissionMode = document.querySelector("#permission-mode");
const signatureAccessMode = document.querySelector("#signature-access-mode");
const signatureAccessDescription = document.querySelector("#signature-access-description");
const signatureGuidedStatus = document.querySelector("#signature-guided-status");
const signatureSwarmStatus = document.querySelector("#signature-swarm-status");
const signatureAccessDescriptions = {
	chat: "Conversation mode. Coding tools are not selected.",
	// The CLI applies the allow/deny rules in your settings first, so these
	// say what the mode adds on top, not what every call does.
	acceptEdits: "File edits are accepted automatically; other actions follow your allow list or ask.",
	default: "Asks before any action your allow list in settings.json does not already permit.",
	plan: "Read-only planning; source edits are not accepted.",
	bypassPermissions: "Every tool call runs without asking.",
};
function updateSignatureAccess() {
	signatureAccessMode.textContent = permissionMode.selectedOptions[0]?.textContent ?? "Unknown";
	signatureAccessDescription.textContent = i18n(signatureAccessDescriptions[permissionMode.value] ?? "Mode details unavailable.");
}
for (const [sourceId, destination] of [
	["multi-gate-title", signatureGuidedStatus],
	["swarm-evaluation-status", signatureSwarmStatus],
]) {
	const source = document.getElementById(sourceId);
	const sync = () => { destination.textContent = source.textContent; };
	new MutationObserver(sync).observe(source, { childList: true, characterData: true, subtree: true });
	sync();
}
const sessionLabel = document.querySelector("#session-label");
const sessionTitle = document.querySelector("#session-title");
const sessionModel = document.querySelector("#session-model");
const metaSession = document.querySelector("#meta-session");
const metaMode = document.querySelector("#meta-mode");
const threadTitle = document.querySelector("#thread-title");
const accountLabel = document.querySelector("#account-label");

// Nakata workspace chrome
const navButtons = [...document.querySelectorAll(".nav-btn")];
const panelViews = {
	sessions: document.querySelector("#sessions-view"),
	artifacts: document.querySelector("#artifacts-view"),
};
const artifactList = document.querySelector("#artifact-list");
const artifactSearch = document.querySelector("#artifact-search");
const queueChip = document.querySelector("#queue-chip");
const queueCount = document.querySelector("#queue-count");
const queueClear = document.querySelector("#queue-clear");
const modelPicker = document.querySelector("#model-picker");
const settingsModel = document.querySelector("#settings-model");
const paletteBackdrop = document.querySelector("#palette-backdrop");
const paletteInput = document.querySelector("#palette-input");
const paletteResults = document.querySelector("#palette-results");

// Onboarding
const onboarding = document.querySelector("#onboarding");
const onboardingWorkspace = document.querySelector("#onboarding-workspace");
const onboardingModel = document.querySelector("#onboarding-model");
const onboardingStart = document.querySelector("#onboarding-start");

const modeLabels = { chat: "Chat", default: "Review", acceptEdits: "Edit", plan: "Plan", bypassPermissions: "Bypass" };
const UNTITLED = "Untitled thread";
const DEFAULT_MODEL = "deepseek-v4-pro";
const CHAT_DIR = "~/Nakata Chat";

const prefs = {
	get(key, fallback) {
		try {
			const value = localStorage.getItem(`svelka.prefs.${key}`);
			return value === null ? fallback : value;
		} catch {
			return fallback;
		}
	},
	set(key, value) {
		try {
			localStorage.setItem(`svelka.prefs.${key}`, value);
		} catch {
			// storage unavailable (e.g. file:// in some browsers): non-fatal
		}
	},
};

// Reasoning effort: stored locally, sent with every run (see run()).
const effortPicker = document.querySelector("#effort-picker");
if (effortPicker) {
	effortPicker.value = prefs.get("effort", "");
	effortPicker.addEventListener("change", () => {
		prefs.set("effort", effortPicker.value);
		schedulePrewarm();
	});
}

let state = createRunState();
let artifacts = []; // touched file paths, insertion order
let artifactLinks = []; // { url, label } from assistant prose, deduped by url
let artifactQuery = ""; // gallery search filter
let review = createReviewState();
// Thread tabs (M9): the globals above are always the ACTIVE tab's data; the
// list of open threads lives here and switching swaps the globals in place.
let threads = createThreads();
let activeThreadId = null; // mirrors threads.activeId
let runningThreads = new Set(); // tabs with an active run (parallel runs)
let pendingOrb = null;
let replyOrb = null;
let lastReplyFace = null;
let streamedThisRun = false;
let palette = createPalette([]);
let appSandboxed = false;
let recallIndex = -1; // position in state.promptHistory while browsing
let statusLog = []; // { text, tone } newest-first for the composer status stack
const previewCandidates = new Map();

// ---- Controller declarations (wired below once DOM/helpers exist) ----------
let railPanes;
let explorerEditor;
let composerMedia;
let botsUi;
let settingsChrome;
let sessionsPanel;

const workspaceCwd = () => explorerEditor.workspaceCwd();
const setWorkspace = (path) => explorerEditor.setWorkspace(path);
const markActiveProject = () => explorerEditor.markActiveProject();
const loadRoot = () => explorerEditor.loadRoot();
const renderTabs = () => explorerEditor.renderTabs();
const previewAgentFile = (path) => explorerEditor.previewAgentFile(path);
const openFile = (path, name) => explorerEditor.openFile(path, name);
const saveActive = () => explorerEditor.saveActive();

const showRailTab = (name) => railPanes.showRailTab(name);
const renderTimeline = () => railPanes.renderTimeline();
const loadGit = () => railPanes.loadGit();
const renderGit = () => railPanes.renderGit();

const loadSessions = () => sessionsPanel.loadSessions();
const renderSessions = () => sessionsPanel.renderSessions();
const openSessionMenu = (anchor, items) => sessionsPanel.openSessionMenu(anchor, items);

const setRunState = (statusText, detail, tone) => settingsChrome.setRunState(statusText, detail, tone);
const renderStatusBar = () => settingsChrome.renderStatusBar();
const renderSessionDiff = () => settingsChrome.renderSessionDiff();
const renderProviderStatus = () => settingsChrome.renderProviderStatus();
const populateModelPicker = () => settingsChrome.populateModelPicker();
const threadModel = (threadId) => settingsChrome.threadModel(threadId);
const takeModelOverride = (threadId) => settingsChrome.takeModelOverride(threadId);
const noteModelOutcome = (model, err) => settingsChrome.noteModelOutcome(model, err);
const alternateModel = (current) => settingsChrome.alternateModel(current);
const loadModelCatalog = () => settingsChrome.loadModelCatalog();
const openModelMenu = (onPick) => settingsChrome.openModelMenu(onPick);
const pickModel = (model) => settingsChrome.pickModel(model);
const refreshAuth = (force) => settingsChrome.refreshAuth(force);

const threadBots = new Map();
const botMood = (threadId, mood) => botsUi.botMood(threadId, mood);
const updateBotChip = () => botsUi?.updateBotChip();
const rememberBotForThread = (threadId) => botsUi.rememberBotForThread(threadId);
const restoreBotForSession = (threadId, sessionId) => botsUi.restoreBotForSession(threadId, sessionId);
const teachBot = (threadId, text, source) => botsUi.teachBot(threadId, text, source);
const onReplyFeedback = (index, value, row) => botsUi.onReplyFeedback(index, value, row);
const maybeLearnFromCorrection = (threadId, prompt) => botsUi.maybeLearnFromCorrection(threadId, prompt);
const faceFlash = (expr, threadId, ms) => botsUi.faceFlash(expr, threadId, ms);
const reactToTool = (runId, event) => botsUi.reactToTool(runId, event);

/** The tool steps of the thread's latest finished run (settled chain). */
function lastTurnSteps() {
	const chains = settledChains.get(activeThreadId) ?? [];
	return chains.at(-1)?.steps ?? [];
}
/** Steps that ran and failed (a denied call or a post-edit hook note is not a failure). */
function failedStep(entry) {
	return entry?.kind === "tool" && entry.isError && !isDeniedResult(entry.result) && !postHookFlagged(entry);
}

// A new, empty thread asks for a spare CLI child with the settings its first
// turn will use, so that turn skips the CLI's start-up. Debounced; the app
// keeps at most one spare and reuses a matching one.
let prewarmTimer = null;
function schedulePrewarm() {
	clearTimeout(prewarmTimer);
	prewarmTimer = setTimeout(() => {
		const tab = threads.tabs.find((t) => t.id === activeThreadId);
		if (!tab || tab.sessionId || (tab.state?.messages?.length ?? 0) > 0) return;
		if (threadBots.has(activeThreadId) || runnerOf(activeThreadId).isRunning) return;
		void invoke("prewarm_run", {
			cwd: agentCwdFor(activeThreadId),
			permissionMode: permissionMode.value,
			model: modelPicker.value || undefined,
			effort: prefs.get("effort", "") || undefined,
		}).catch(() => {});
	}, 600);
}

function lastAssistantIndex() {
	for (let i = state.messages.length - 1; i >= 0; i--) if (state.messages[i].role === "assistant") return i;
	return -1;
}

const NAKATA_WORKBENCH_PERSONA = [
  "You are Nakata, a capable, warm, context-aware assistant and creative collaborator — not a terse command bot.",
  "Speak naturally in the user's language. Match the requested depth: concise for simple questions, clear and patient when teaching, thorough for complex work.",
  "Treat the whole thread, open workspace, attached files and prior outputs as shared context. Carry forward decisions and constraints without asking the user to repeat them.",
  "Use readable Markdown: headings, paragraphs, emphasis, ordered and unordered lists, task lists, GFM tables, inline code and language-tagged code fences.",
  "Use a Mermaid flowchart fence when a process or architecture is easier to understand visually. Keep Mermaid syntax valid and simple (flowchart LR, A[Input] --> B[Result]).",
  "Use a fenced chart block containing JSON (chartType, title, xKey, series, data) only when actual numeric data is supplied or verified. Never invent chart values.",
  "Images are opt-in. Do not search for, fetch, attach, generate, or display images unless the user explicitly asks to see, find, show, create, or edit an image. Merely mentioning a photo, image, picture, product, city, landmark, place, design, or visual subject is not an image request.",
  "Use supported Nakata image, file and editing tools only when the user explicitly requests that action. Never invent an asset URL or claim an action succeeded without confirmation.",
  "For multi-step work, plan briefly, perform the supported actions, verify them and report concrete outcomes and blockers.",
  "Never invent research, citations, tool use, test results, files, data or completed actions. Do not reveal hidden chain-of-thought; provide concise rationale and verifiable evidence instead.",
].join(" \n");

// The Workflow / Access panel is a native <details>: close it on outside click or Escape.
const workflowAccess = document.querySelector("#signature-workflow-access");
document.addEventListener("click", (event) => {
	if (workflowAccess?.open && !workflowAccess.contains(event.target)) {
		workflowAccess.open = false;
	}
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && workflowAccess?.open) workflowAccess.open = false;
});

/**
 * Pin the runner to a persisted session so the next run continues it, and
 * load the persisted transcript into the active thread so the past
 * chronology (narration, tools, results) is visible again — not a blank
 * conversation. Tool/result ordering survives because the transcript lines
 * are replayed in file order; raw tool payloads stay in the expand surface.
 */
async function resumeSession(sessionId, snippet, path) {
	const threadId = activeThreadId;
	const runner = activeRunner();
	runner.resume(sessionId);
	// The session lives in the project listed in the sidebar right now.
	threads = updateThread(threads, activeThreadId, { cwd: workspaceCwd(), scope: currentScope() });
	setTitle(readableTitle(snippet) || "Resumed session");
	if (document.documentElement.classList.contains("ui-signature")) renderSessions();
	const short = sessionId.slice(0, 8);
	sessionLabel.textContent = `SESSION ${short}`;
	metaSession.textContent = short;
	// Rebuild the conversation from the persisted jsonl transcript.
	let transcriptMessages = [];
	let transcriptLedger = [];
	const transcriptChains = [];
	try {
		const raw = await invoke("read_session", { path });
		const entries = parseTranscript(raw, { withTools: true });
		// Tools that ran between two messages form one settled chain, drawn
		// above the message that followed them (as it was during the run).
		let group = [];
		const flushGroup = () => {
			if (group.length) transcriptChains.push({ msgIndex: transcriptMessages.length, steps: group });
			group = [];
		};
		const byId = new Map();
		for (const entry of entries) {
			if (entry.role === "user" || entry.role === "assistant" || entry.role === "error") {
				flushGroup();
				transcriptMessages.push({ role: entry.role, text: entry.text });
			} else if (entry.role === "tool_call") {
				const step = { kind: "tool", id: entry.id, name: entry.name, input: entry.input, status: "done", result: null, isError: false };
				transcriptLedger.push(step);
				group.push(step);
				if (entry.id) byId.set(entry.id, step);
			} else if (entry.role === "tool_result") {
				const step = entry.id ? byId.get(entry.id) : null;
				if (step) {
					step.result = entry.result;
					step.isError = entry.isError;
				} else {
					const orphan = { kind: "tool", id: entry.id, name: entry.name, status: "done", result: entry.result, isError: entry.isError };
					transcriptLedger.push(orphan);
					group.push(orphan);
				}
			}
		}
		// Tools after the last message (an interrupted run) anchor past the end.
		flushGroup();
	} catch {
		// Unreadable/absent transcript: resume with a fresh conversation; the
		// runner still continues the persisted session on the next message.
	}
	// The session's last context size sits next to its transcript.
	let resumedContext = null;
	if (typeof path === "string" && path.endsWith(".jsonl")) {
		try {
			const usage = JSON.parse(await invoke("read_session", { path: path.replace(/\.jsonl$/, ".usage.json") }));
			if (Number.isFinite(usage?.context) && usage.context > 0) resumedContext = usage.context;
		} catch {
			// No usage file yet: the meter fills in after the next run.
		}
	}
	// A fresh state, not a copy of the tab's previous one: the old chat's
	// context meter, usage, error and prompt history must not carry over.
	const resumedState = {
		...createRunState(),
		status: "idle",
		sessionId,
		messages: transcriptMessages,
		ledger: transcriptLedger,
		contextTokens: resumedContext,
		promptHistory: transcriptMessages.filter((m) => m.role === "user").map((m) => m.text),
	};
	// The files, images and links a past chat produced live only in memory;
	// rebuild them from its transcript so Artifacts is not empty on resume.
	let resumedArtifacts = [];
	let resumedLinks = [];
	for (const step of transcriptLedger) {
		const path = extractToolFilePath(step.name, step.input);
		if (path && !step.isError) resumedArtifacts = addArtifact(resumedArtifacts, path);
		if (typeof step.result === "string") {
			for (const image of extractSavedImagePaths(step.result)) resumedArtifacts = addArtifact(resumedArtifacts, image);
		}
	}
	for (const message of transcriptMessages) {
		if (message.role !== "assistant") continue;
		const links = extractLinks(message.text);
		if (links.length) resumedLinks = addLinks(resumedLinks, links);
		for (const image of extractSavedImagePaths(message.text)) resumedArtifacts = addArtifact(resumedArtifacts, image);
	}
	if (!threads.tabs.some((tab) => tab.id === threadId) || runner.sessionId !== sessionId || runner.isRunning) return;
	threads = updateThread(threads, threadId, { state: resumedState, sessionId, artifacts: resumedArtifacts, artifactLinks: resumedLinks });
	settledChains.set(threadId, transcriptChains);
	void restoreBotForSession(threadId, sessionId);
	if (threadId !== activeThreadId) return;
	state = resumedState;
	artifacts = resumedArtifacts;
	artifactLinks = resumedLinks;
	renderStatusBar();
	renderConversation();
	renderLedger();
	renderTimeline();
	renderArtifacts();
	setRunState(
		"Resumed",
		transcriptMessages.length
			? `${transcriptMessages.length} past messages loaded — next message continues this session.`
			: "Next message continues this persisted session.",
		"idle",
	);
	input.focus();
}

// Pending indicator: live dots, what the run is doing ("Thinking", or the
// running tool's activity such as "Testing"), and elapsed time since the run
// started. Elapsed time ticks in place once a second instead of re-rendering
// the conversation; it is aria-hidden so screen readers are not spammed.
const runStartedAt = new Map(); // threadId -> ms timestamp
// threadId -> ledger length when the run began, so the in-conversation step
// chain shows only THIS run's tools (the ledger itself spans the whole thread).
const runLedgerStart = new Map();
const runMsgStart = new Map();
// Finished runs' chains per thread: {msgIndex, steps}. In-memory only.
const settledChains = new Map();

// Small stroke icons for the run chain, one per step family. Static markup
// (no user input), drawn with currentColor so the theme owns the colour.
const STEP_ICONS = {
	search: '<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2L14 14"/>',
	file: '<path d="M4 1.8h5l3 3V14H4z"/><path d="M9 1.8v3h3"/>',
	edit: '<path d="M10.8 2.4l2.8 2.8L5.4 13.4 2.2 13.8l.4-3.2z"/>',
	terminal: '<path d="M2.5 4.5L6 8l-3.5 3.5"/><path d="M8 12h5.5"/>',
	web: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6"/><path d="M8 2.2c1.8 1.6 2.6 3.6 2.6 5.8S9.8 12.2 8 13.8C6.2 12.2 5.4 10.2 5.4 8S6.2 3.8 8 2.2z"/>',
	generic: '<circle cx="8" cy="8" r="3"/>',
	think: '<path d="M8 1.5l1.4 4.1 4.1 1.4-4.1 1.4L8 12.5 6.6 8.4 2.5 7l4.1-1.4z"/>',
};
const stepIconTemplates = new Map();
function stepIconNode(name, kind = stepIconKind(name)) {
	const span = document.createElement("span");
	span.className = "run-step-icon";
	span.setAttribute("aria-hidden", "true");
	let tpl = stepIconTemplates.get(kind);
	if (!tpl) {
		const host = document.createElement("span");
		host.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${STEP_ICONS[kind]}</svg>`;
		tpl = host.firstChild;
		if (tpl) stepIconTemplates.set(kind, tpl);
	}
	if (tpl && typeof tpl.cloneNode === "function") span.append(tpl.cloneNode(true));
	else span.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${STEP_ICONS[kind]}</svg>`;
	return span;
}
let pendingTimer = null;

function formatElapsed(ms) {
	const total = Math.max(0, Math.floor(ms / 1000));
	if (total < 60) return `${total}s`;
	return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

function findLastRunningTool(ledger) {
	for (let i = ledger.length - 1; i >= 0; i--) {
		const entry = ledger[i];
		if (entry.kind === "tool" && entry.status === "running") return entry;
	}
	return undefined;
}

function findDirectMessage(cls, excludeCls = "") {
	for (const el of messages.children) {
		if (el.classList.contains("message") && el.classList.contains(cls) && (!excludeCls || !el.classList.contains(excludeCls))) {
			return el;
		}
	}
	return null;
}

function findDirectChildByClass(parent, cls) {
	for (const el of parent.children) {
		if (el.classList.contains(cls)) return el;
	}
	return null;
}

function renderPendingIndicator() {
	ensureRunStart();
	const runningTool = findLastRunningTool(state.ledger);
	const node = document.createElement("article");
	node.className = "message pending";
	const dots = document.createElement("span");
	dots.className = "thinking-dots";
	dots.setAttribute("aria-hidden", "true");
	dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
	const label = document.createElement("span");
	label.className = "thinking-label";
	label.textContent = runningTool ? liveHeadline(runningTool).replace(/…$/, "") : i18n("Thinking");
	const time = document.createElement("span");
	time.className = "thinking-time";
	time.setAttribute("aria-hidden", "true");
	time.textContent = formatElapsed(Date.now() - runStartedAt.get(activeThreadId));
	const star = stepIconNode("", "think");
	star.classList.add("pending-star");
	// The Nakata orb (or the bound bot's) thinks along while the run is live.
	// One element is reused across re-renders so its timers never pile up.
	const bot = threadBots.get(activeThreadId);
	pendingOrb ??= createOrb({ size: 22, color: NAKATA_ORB_COLOR, expression: "thinking", blink: true });
	pendingOrb.setColor(bot?.color || NAKATA_ORB_COLOR);
	pendingOrb.set(runningTool ? exprForTool(runningTool.name) : "thinking");
	pendingOrb.el.classList.add("pending-orb");
	node.append(pendingOrb.el, star, dots, label, time);
	const steps = buildRunSteps();
	if (steps) node.append(steps);
	queueMicrotask(paintLiveActivity);
	return node;
}

// Live tool activity that never enters the run state: args still streaming
// for a big Write/Edit (tool_progress) and a running tool's partial output
// (tool_output, e.g. Bash stdout). Keyed by thread; painted straight onto the
// pending/live-tail rows so a chatty build never re-renders the conversation.
const liveActivity = new Map();

function formatChars(n) {
	if (n < 1000) return `${n} chars`;
	return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k chars`;
}

function noteLiveActivity(threadId, event) {
	const cur = liveActivity.get(threadId) ?? {};
	if (event.type === "tool_progress") {
		liveActivity.set(threadId, { ...cur, progress: { name: event.name || "", chars: Number(event.chars) || 0 } });
	} else if (event.type === "tool_output" && event.chunk) {
		const text = ((cur.output?.id === event.id ? cur.output.text : "") + event.chunk).slice(-4000);
		liveActivity.set(threadId, { ...cur, output: { id: event.id, text } });
	} else if (event.type === "status" && event.content) {
		liveActivity.set(threadId, { ...cur, status: providerStatusText(event.content) });
	}
}

/** "Waiting 3s before retrying the connection. The same task will resume."
 *  -> "Provider busy — retrying in 3s…" (the run is not frozen). */
function providerStatusText(message) {
	const wait = String(message).match(/Waiting (\d+)s/);
	if (wait) return i18n("Provider busy — retrying in {s}s", { s: wait[1] });
	if (/capacity/i.test(message)) return i18n("Waiting for provider capacity");
	if (/resuming|restored/i.test(message)) return i18n("Retrying");
	return String(message).replace(/\s*The same task will resume\.?$/, "");
}

function clearLiveActivity(threadId, event) {
	const cur = liveActivity.get(threadId);
	if (!cur) return;
	if (event.type === "result" || event.type === "error") return void liveActivity.delete(threadId);
	// Real output arrived: the retry notice is over.
	if ((event.type === "text" || event.type === "tool_call") && cur.status) liveActivity.set(threadId, { ...cur, status: undefined });
	if (event.type === "tool_call") liveActivity.set(threadId, { ...cur, progress: undefined, status: undefined });
	if (event.type === "tool_result" && cur.output?.id === event.id) liveActivity.set(threadId, { ...cur, output: undefined });
}

const ANSI_ESCAPE_RE = new RegExp("\\u001b\\[[0-9;?]*[A-Za-z]", "g");

function liveOutputLines(text, max = 3) {
	return String(text)
		.replace(ANSI_ESCAPE_RE, "")
		.split(/\r?\n|\r/)
		.map((line) => line.trimEnd())
		.filter((line) => line.trim())
		.slice(-max)
		.join("\n");
}

// A command that is clearly taking a while (it is printing, or has run a few
// seconds) can be moved to the background so the agent keeps working.
const toolStartedAt = new Map();
const BACKGROUND_OFFER_MS = 3000;
const backgroundRequested = new Set();

function syncBackgroundOffer(node, runningTool, act) {
	let button = findDirectChildByClass(node, "live-bg");
	const eligible =
		runningTool && /^(Bash|Monitor)$/.test(runningTool.name ?? "") && runningTool.id &&
		(act?.output?.id === runningTool.id || Date.now() - (toolStartedAt.get(runningTool.id) ?? Date.now()) >= BACKGROUND_OFFER_MS);
	if (!eligible) {
		button?.remove();
		return;
	}
	if (button?.dataset.toolId === runningTool.id) return;
	button?.remove();
	button = document.createElement("button");
	button.type = "button";
	button.className = "live-bg";
	button.dataset.toolId = runningTool.id;
	const pending = backgroundRequested.has(runningTool.id);
	button.textContent = pending ? "Moving to background…" : "Run in background";
	button.disabled = pending;
	button.title = "Keep this command running and let the agent continue";
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		const runId = activeRunIdFor(activeThreadId);
		const toolId = button.dataset.toolId;
		if (!runId || !toolId) return;
		backgroundRequested.add(toolId);
		button.disabled = true;
		button.textContent = "Moving to background…";
		invoke("background_tool", { runId, toolId }).catch((error) => {
			backgroundRequested.delete(toolId);
			button.disabled = false;
			button.textContent = "Run in background";
			pushStatus(`Could not move it to the background: ${error}`, "info");
		});
	});
	const label = findDirectChildByClass(node, "thinking-time") ?? findDirectChildByClass(node, "thinking-label");
	if (label) label.after(button);
	else node.append(button);
}

/** A permission/question card is open for the active thread's live run. */
function awaitingApprovalNow() {
	const liveRun = activeRunIdFor(activeThreadId);
	return Boolean(askState && liveRun && askState.runId === liveRun);
}

// Repaint the live label / output peek from liveActivity onto whichever
// pending rows are on screen (cheap: no conversation re-render).
function paintLiveActivity() {
	const act = liveActivity.get(activeThreadId);
	const runningTool = findLastRunningTool(state.ledger);
	// A permission/question card for THIS thread's run is open: nothing runs
	// until the user answers, so say that instead of "Running…".
	const awaiting = awaitingApprovalNow();
	const liveChain = findDirectMessage("run-chain");
	const headEl = liveChain?.classList.contains("live") ? findDirectChildByClass(liveChain, "run-head") : null;
	const head = headEl ? findDirectChildByClass(headEl, "run-head-label") : null;
	if (head && awaiting) head.textContent = i18n("Waiting for your approval…");
	else if (head && head.textContent.startsWith(i18n("Waiting for your approval"))) head.textContent = liveHeadline(runningTool);
	for (const node of messages.children) {
		if (!node.classList.contains("message") || !node.classList.contains("pending")) continue;
		const label = findDirectChildByClass(node, "thinking-label");
		if (awaiting) {
			if (label) {
				label.textContent = i18n("Waiting for your approval");
				label.dataset.live = "1";
			}
			node.querySelector(".live-bg")?.remove();
			// Waiting on the user's decision: the mascot is undecided too.
			pendingOrb?.set("unsure");
			continue;
		}
		if (label && act?.status && !runningTool && !act.progress) {
			label.textContent = act.status;
			label.dataset.live = "1";
		} else if (label && act?.progress && !runningTool) {
			const { name, chars } = act.progress;
			const verb = /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name) ? "Writing" : `Preparing ${name || "tool"}`;
			label.textContent = `${verb}… ${formatChars(chars)}`;
			label.dataset.live = "1";
			pendingOrb?.set(/^(Write|Edit|MultiEdit)$/.test(name) ? "excited" : "thinking");
		} else if (label?.dataset.live) {
			// The streamed call sealed: hand the label back to the run state.
			delete label.dataset.live;
			const idle = node.classList.contains("live-tail") ? i18n("Working") : i18n("Thinking");
			label.textContent = runningTool ? liveHeadline(runningTool).replace(/…$/, "") : idle;
		}
		syncBackgroundOffer(node, runningTool, act);
		let peek = findDirectChildByClass(node, "live-output");
		const text = runningTool && act?.output?.id === runningTool.id ? liveOutputLines(act.output.text) : "";
		if (!text) {
			peek?.remove();
			continue;
		}
		if (!peek) {
			peek = document.createElement("pre");
			peek.className = "live-output";
			peek.setAttribute("aria-live", "off");
			const steps = findDirectChildByClass(node, "run-steps");
			if (steps) node.insertBefore(peek, steps);
			else node.append(peek);
		}
		if (peek.textContent !== text) peek.textContent = text;
	}
}

function renderLiveTail() {
	const node = renderPendingIndicator();
	node.classList.add("live-tail");
	node.querySelector(".run-steps")?.remove();
	const runningTool = findLastRunningTool(state.ledger);
	const label = node.querySelector(".thinking-label");
	if (label && !runningTool) label.textContent = "Working";
	queueMicrotask(paintLiveActivity);
	return node;
}

// Record when this run began (and where the ledger and messages stood) the
// first time the conversation renders while it runs.
function ensureRunStart() {
	if (runStartedAt.has(activeThreadId)) return;
	runStartedAt.set(activeThreadId, Date.now());
	runLedgerStart.set(activeThreadId, state.ledger.length);
	runMsgStart.set(activeThreadId, state.messages.length);
}

const liveToolFrom = new Map();

function toolsIn(from, to = state.ledger.length) {
	const out = [];
	for (let i = from; i < to; i++) {
		const entry = state.ledger[i];
		if (entry.kind === "tool") out.push(entry);
	}
	return out;
}

function liveToolEntries() {
	return toolsIn(liveToolFrom.get(activeThreadId) ?? runLedgerStart.get(activeThreadId) ?? 0);
}

function runChainLayout() {
	const chains = new Map();
	let cursor = runLedgerStart.get(activeThreadId) ?? 0;
	let anchor = -1;
	for (let i = runMsgStart.get(activeThreadId) ?? 0; i < state.messages.length; i++) {
		const message = state.messages[i];
		// A run that ended in an error (or a Stop) has no reply: its steps sit
		// above the error row instead of vanishing.
		if ((message.role === "assistant" || message.role === "error") && anchor === -1) anchor = i;
		if (message.role === "user" && Number.isInteger(message.ledgerAt) && message.ledgerAt >= cursor) {
			chains.set(anchor === -1 ? i : anchor, toolsIn(cursor, message.ledgerAt));
			cursor = message.ledgerAt;
			anchor = -1;
		}
	}
	liveToolFrom.set(activeThreadId, cursor);
	return { chains, liveAnchor: anchor };
}

// Steps the user expanded, keyed by thread + tool id; survives chain refreshes.
const openSteps = new Set();
/** `${threadId}:${toolId}` -> file content read when the edit was requested;
 *  locates the edit in the file so its diff carries real line numbers. */
const editSnapshots = new Map();
/** Diff cards the user expanded past the preview cap. */
const expandedDiffs = new Set();
const DIFF_PREVIEW_ROWS = 30;
/** Larger files are not kept for line numbering; the diff still renders. */
const MAX_SNAPSHOT_CHARS = 2_000_000;

/**
 * Read a file the agent is about to change, for the diff's "before" side.
 * The agent may legitimately touch a file outside the workspace (an absolute
 * path elsewhere under the user's control); the workspace-scoped read refuses
 * that, which left the "before" empty — a Write over an existing file then
 * counted every line as added. Retry such a path rooted at its own folder.
 * A file that does not exist yet reads as "".
 */
async function readAgentFile(threadId, path) {
	try {
		return await invoke("read_file", { cwd: agentCwdFor(threadId), path });
	} catch (error) {
		const absolute = typeof path === "string" && (path.startsWith("/") || path.startsWith("~/"));
		if (!absolute || !String(error).includes("escapes the workspace")) return "";
		const dir = path.slice(0, path.lastIndexOf("/")) || "/";
		try {
			return await invoke("read_file", { cwd: dir, path });
		} catch {
			return "";
		}
	}
}

/** write_file with the same outside-the-workspace fallback as readAgentFile:
 *  the agent may edit an absolute path elsewhere, and the review actions must
 *  be able to put it back. */
async function writeAgentFile(threadId, path, content) {
	try {
		return await invoke("write_file", { cwd: agentCwdFor(threadId), path, content });
	} catch (error) {
		const absolute = typeof path === "string" && (path.startsWith("/") || path.startsWith("~/"));
		if (!absolute || !String(error).includes("escapes the workspace")) throw error;
		return await invoke("write_file", { cwd: path.slice(0, path.lastIndexOf("/")) || "/", path, content });
	}
}

async function captureEditSnapshot(threadId, toolId, input) {
	const path = input?.file_path ?? input?.path;
	if (typeof path !== "string" || !path) return;
	// "" = new file: nothing on disk yet, every line is an addition.
	const content = await readAgentFile(threadId, path);
	if (typeof content !== "string" || content.length > MAX_SNAPSHOT_CHARS) return;
	editSnapshots.set(`${threadId}:${toolId}`, content);
	if (threadId === activeThreadId) refreshRunChain();
}

/** The numbered, coloured diff an edit step shows under its row. */
function diffCard(entry, key) {
	const diff = editDiff(entry.name, entry.input, editSnapshots.get(key));
	if (!diff) return null;
	const card = document.createElement("div");
	card.className = "diff-card";
	const head = document.createElement("div");
	head.className = "diff-card-head";
	const canPreview = document.documentElement.classList.contains("ui-signature") && diff.path && entry.status !== "running" && !entry.isError;
	const file = document.createElement(canPreview ? "button" : "span");
	file.className = "diff-card-path";
	file.textContent = diff.path || entry.name;
	if (canPreview) {
		file.type = "button";
		file.setAttribute("aria-label", `Preview ${diff.path}`);
		file.addEventListener("click", () => void previewAgentFile(diff.path));
	}
	const stats = document.createElement("span");
	stats.className = "diff-card-stats";
	const plus = document.createElement("span");
	plus.className = "diff-plus";
	plus.textContent = `+${diff.added}`;
	const minus = document.createElement("span");
	minus.className = "diff-minus";
	minus.textContent = `−${diff.removed}`;
	stats.append(plus, minus);
	head.append(file, stats);
	card.append(head);
	const expanded = expandedDiffs.has(key);
	const shown = expanded ? diff.rows : diff.rows.slice(0, DIFF_PREVIEW_ROWS);
	const body = document.createElement("div");
	body.className = "diff-card-body";
	for (const row of shown) {
		const line = document.createElement("div");
		line.className = `diff-row ${row.type}`;
		if (row.type === "gap") {
			line.textContent = "⋯";
			body.append(line);
			continue;
		}
		const num = document.createElement("span");
		num.className = "diff-num";
		const n = row.type === "remove" ? row.oldNo : row.newNo;
		num.textContent = n == null ? "" : String(n);
		const sign = document.createElement("span");
		sign.className = "diff-sign";
		sign.textContent = row.type === "add" ? "+" : row.type === "remove" ? "-" : " ";
		const text = document.createElement("span");
		text.className = "diff-text";
		text.textContent = row.line;
		line.append(num, sign, text);
		body.append(line);
	}
	card.append(body);
	const hidden = diff.rows.length - shown.length;
	if (hidden > 0 || expanded) {
		const more = document.createElement("button");
		more.type = "button";
		more.className = "diff-card-more";
		more.textContent = expanded ? "Show less" : `Show ${hidden} more line${hidden === 1 ? "" : "s"}`;
		more.addEventListener("click", (event) => {
			event.stopPropagation();
			if (expandedDiffs.has(key)) expandedDiffs.delete(key);
			else expandedDiffs.add(key);
			card.replaceWith(diffCard(entry, key) ?? card);
		});
		card.append(more);
	}
	return card;
}

function stepDetail(entry) {
	const box = document.createElement("div");
	box.className = "run-step-detail";
	const input = entry.input ?? {};
	const call = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url;
	const callText = call ?? (Object.keys(input).length ? JSON.stringify(input) : "");
	if (callText) {
		const pre = document.createElement("pre");
		pre.className = "run-step-call";
		pre.textContent = String(callText);
		box.append(pre);
	}
	if (entry.result != null && entry.result !== "") {
		const pre = document.createElement("pre");
		pre.className = "run-step-result";
		// Tool output often carries terminal colour codes (Prettier, test
		// runners); they are noise in a <pre>.
		const text = (typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result))
			.replace(ANSI_ESCAPE_RE, "");
		pre.textContent = text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
		box.append(pre);
	}
	if (!box.childElementCount) box.textContent = entry.status === "running" ? "Running…" : "No output";
	return box;
}

function reconcileChildren(parent, desired) {
	const cur = parent.children;
	if (cur.length === desired.length) {
		let same = true;
		for (let i = 0; i < desired.length; i++) {
			if (cur[i] !== desired[i]) { same = false; break; }
		}
		if (same) return;
	}
	if (cur.length + 1 === desired.length) {
		let prefixSame = true;
		for (let i = 0; i < cur.length; i++) {
			if (cur[i] !== desired[i]) { prefixSame = false; break; }
		}
		if (prefixSame) {
			parent.append(desired[desired.length - 1]);
			return;
		}
	}
	const frag = document.createDocumentFragment();
	for (const child of desired) frag.append(child);
	parent.replaceChildren(frag);
}

// Reconcile `.run-steps` in-place keyed by `${activeThreadId}:${entry.id}` so
// tool updates only create/patch the changed step while preserving openSteps
// and signatureShellGroups <details> state.
function createStepRecord(entry, stepKey, baseKey) {
	const li = document.createElement("li");
	const row = document.createElement("button");
	row.type = "button";
	row.className = "run-step-row";
	const icon = stepIconNode(entry.name);
	const text = document.createElement("span");
	text.className = "run-step-text";
	row.append(icon, text);
	li.append(row);
	const rec = {
		li,
		row,
		icon,
		text,
		entry: null,
		isWaiting: null,
		streak: -1,
		faceEl: null,
		showDiff: false,
		snapshot: undefined,
		diffKey: baseKey,
		stepKey,
		setOpen: null,
	};
	const setOpen = (open) => {
		li.classList.toggle("open", open);
		findDirectChildByClass(li, "run-step-detail")?.remove();
		if (open) li.append(stepDetail(rec.entry));
	};
	row.addEventListener("click", () => {
		const open = !li.classList.contains("open");
		if (open) openSteps.add(stepKey);
		else openSteps.delete(stepKey);
		setOpen(open);
	});
	rec.setOpen = setOpen;
	return rec;
}

function patchStepRecord(rec, entry, isWaiting, streak, showDiff, snapshot) {
	const entryChanged = rec.entry !== entry;
	if (entryChanged || rec.isWaiting !== isWaiting) {
		const stepState = postHookFlagged(entry) ? " warn" : isDeniedResult(entry.result) ? " denied" : entry.isError ? " error" : "";
		const isOpen = openSteps.has(rec.stepKey);
		rec.li.className = `run-step${entry.status === "running" ? " running" : ""}${stepState}${isOpen ? " open" : ""}`;
		if (isWaiting) {
			const target = toolTarget(entry.name, entry.input);
			rec.text.textContent = target ? `Waiting for approval: ${target}` : "Waiting for approval";
		} else {
			rec.text.textContent = stepSentence(entry);
		}
		if (rec.entry && rec.entry.name !== entry.name) {
			const nextIcon = stepIconNode(entry.name);
			rec.icon.replaceWith(nextIcon);
			rec.icon = nextIcon;
		}
		rec.entry = entry;
		rec.isWaiting = isWaiting;
		if (isOpen && (entryChanged || !findDirectChildByClass(rec.li, "run-step-detail"))) {
			rec.setOpen(true);
		}
	}

	if (rec.streak !== streak) {
		rec.faceEl?.remove();
		rec.faceEl = null;
		if (streak > 0) {
			const face = createOrb({ size: 20, color: NAKATA_ORB_COLOR, expression: streak >= 2 ? "angry" : "surprised", blink: false });
			face.el.classList.add("step-face");
			rec.row.append(face.el);
			rec.faceEl = face.el;
		}
		rec.streak = streak;
	}

	if (rec.showDiff !== showDiff || (showDiff && (entryChanged || rec.snapshot !== snapshot))) {
		findDirectChildByClass(rec.li, "diff-card")?.remove();
		if (showDiff) {
			const card = diffCard(entry, rec.diffKey);
			if (card) {
				const detailEl = findDirectChildByClass(rec.li, "run-step-detail");
				if (detailEl) rec.li.insertBefore(card, detailEl);
				else rec.li.append(card);
			}
		}
		rec.showDiff = showDiff;
		rec.snapshot = snapshot;
	}
}

function syncRunSteps(stepsEl, entries) {
	const stepByKey = (stepsEl._stepByKey ??= new Map());
	const groupByFirstKey = (stepsEl._groupByFirstKey ??= new Map());
	const awaiting = awaitingApprovalNow();
	const isSignature = document.documentElement.classList.contains("ui-signature");

	// O(1) incremental fast-path for Current mode when entries only appended 1 or settled in-place
	const prevEntries = stepsEl._prevEntries;
	const prevRecs = stepsEl._prevRecs;
	const prevThread = stepsEl._prevThread;
	if (!isSignature && !awaiting && prevEntries && prevRecs && prevThread === activeThreadId) {
		const n = entries.length;
		const pn = prevEntries.length;
		if (n === pn && n > 0) {
			let firstDiff = -1;
			let multiDiff = false;
			for (let i = n - 1; i >= 0; i--) {
				if (entries[i] !== prevEntries[i]) {
					if (firstDiff !== -1) { multiDiff = true; break; }
					firstDiff = i;
				}
			}
			if (!multiDiff) {
				if (firstDiff !== -1) {
					const entry = entries[firstDiff];
					const rec = prevRecs[firstDiff];
					const prevFailed = firstDiff > 0 ? failedStep(entries[firstDiff - 1]) : false;
					const showFace = failedStep(entry) && entry.status !== "running";
					const streak = showFace ? (prevFailed ? 2 : 1) : 0;
					const showDiff = isEditTool(entry.name) && editLanded(entry);
					const snapshot = showDiff ? editSnapshots.get(rec.diffKey) : undefined;
					patchStepRecord(rec, entry, false, streak, showDiff, snapshot);
					if (firstDiff + 1 < n) {
						const nextEntry = entries[firstDiff + 1];
						const nextRec = prevRecs[firstDiff + 1];
						const nextShowFace = failedStep(nextEntry) && nextEntry.status !== "running";
						const nextStreak = nextShowFace ? (failedStep(entry) ? 2 : 1) : 0;
						if (nextRec.streak !== nextStreak) {
							patchStepRecord(nextRec, nextEntry, false, nextStreak, nextRec.showDiff, nextRec.snapshot);
						}
					}
					prevEntries[firstDiff] = entry;
				}
				return;
			}
		} else if (n === pn + 1 && pn > 0 && entries[0] === prevEntries[0] && entries[pn - 1] === prevEntries[pn - 1]) {
			let prefixOk = true;
			for (let i = pn - 2; i > 0; i--) {
				if (entries[i] !== prevEntries[i]) { prefixOk = false; break; }
			}
			if (prefixOk) {
				const entry = entries[pn];
				const baseKey = `${activeThreadId}:${entry.id ?? `idx-${pn}`}`;
				let stepKey = baseKey;
				if (stepByKey.has(stepKey)) {
					let d = 1;
					while (stepByKey.has(`${baseKey}#${d}`)) d++;
					stepKey = `${baseKey}#${d}`;
				}
				const prevFailed = failedStep(entries[pn - 1]);
				const showFace = failedStep(entry) && entry.status !== "running";
				const streak = showFace ? (prevFailed ? 2 : 1) : 0;
				const showDiff = isEditTool(entry.name) && editLanded(entry);
				const snapshot = showDiff ? editSnapshots.get(baseKey) : undefined;
				const rec = createStepRecord(entry, stepKey, baseKey);
				patchStepRecord(rec, entry, false, streak, showDiff, snapshot);
				stepByKey.set(stepKey, rec);
				stepsEl.append(rec.li);
				prevEntries.push(entry);
				prevRecs.push(rec);
				return;
			}
		}
	}

	const seenKeys = new Set();
	const dupCounts = new Map();
	const stepKeys = [];
	const desiredLis = [];
	const nextRecs = [];
	let prevToolFailed = false;

	for (let idx = 0; idx < entries.length; idx++) {
		const entry = entries[idx];
		const baseKey = `${activeThreadId}:${entry.id ?? `idx-${idx}`}`;
		const dup = dupCounts.get(baseKey) ?? 0;
		dupCounts.set(baseKey, dup + 1);
		const stepKey = dup === 0 ? baseKey : `${baseKey}#${dup}`;
		seenKeys.add(stepKey);
		stepKeys.push(stepKey);

		const showFace = failedStep(entry) && entry.status !== "running";
		const streak = showFace ? (prevToolFailed ? 2 : 1) : 0;
		if (entry.kind === "tool") prevToolFailed = failedStep(entry);
		const isWaiting = entry.status === "running" && awaiting;
		const showDiff = isEditTool(entry.name) && editLanded(entry);
		const snapshot = showDiff ? editSnapshots.get(baseKey) : undefined;

		let rec = stepByKey.get(stepKey);
		if (!rec) {
			rec = createStepRecord(entry, stepKey, baseKey);
			stepByKey.set(stepKey, rec);
		}
		patchStepRecord(rec, entry, isWaiting, streak, showDiff, snapshot);
		nextRecs.push(rec);
		desiredLis.push(rec.li);
	}

	for (const k of stepByKey.keys()) {
		if (!seenKeys.has(k)) stepByKey.delete(k);
	}

	stepsEl._prevEntries = entries.slice();
	stepsEl._prevRecs = nextRecs;
	stepsEl._prevThread = activeThreadId;

	if (!isSignature) {
		groupByFirstKey.clear();
		reconcileChildren(stepsEl, desiredLis);
		return;
	}

	// Signature makes completed command bursts one quiet, expandable event.
	// Original Current mode retains its per-tool rendering.
	const groups = signatureShellGroups(entries);
	const expectedTop = [];
	const usedGroupKeys = new Set();
	let gIdx = 0;
	for (let i = 0; i < entries.length;) {
		if (gIdx < groups.length && i === groups[gIdx].start) {
			const { start, end } = groups[gIdx++];
			const groupKey = stepKeys[start];
			usedGroupKeys.add(groupKey);
			let gRec = groupByFirstKey.get(groupKey);
			const count = end - start;
			if (!gRec) {
				const group = document.createElement("li");
				group.className = "run-step-command-group";
				const detail = document.createElement("details");
				detail.className = "run-command-details";
				const summary = document.createElement("summary");
				const nested = document.createElement("ol");
				nested.className = "run-command-items";
				detail.append(summary, nested);
				group.append(detail);
				gRec = { group, summary, nested, count: -1 };
				groupByFirstKey.set(groupKey, gRec);
			}
			if (gRec.count !== count) {
				gRec.summary.textContent = i18n("Commands · {n} completed", { n: count });
				gRec.summary.setAttribute("aria-label", `Expand ${count} completed shell commands`);
				gRec.count = count;
			}
			reconcileChildren(gRec.nested, desiredLis.slice(start, end));
			expectedTop.push(gRec.group);
			i = end;
		} else {
			expectedTop.push(desiredLis[i]);
			i++;
		}
	}
	for (const k of groupByFirstKey.keys()) {
		if (!usedGroupKeys.has(k)) groupByFirstKey.delete(k);
	}
	reconcileChildren(stepsEl, expectedTop);
}

// One step per tool, joined by a thin vertical line; a click opens the real
// call and its output. Null with no tools.
function buildRunSteps(entries = liveToolEntries()) {
	if (!entries.length) return null;
	const steps = document.createElement("ol");
	steps.className = "run-steps";
	syncRunSteps(steps, entries);
	return steps;
}

// The chain above an assistant message: "Thinking…" while the run lives,
// "Thought process" once it is settled, then one step per tool.
// Step chains open or folded by default (Settings → Steps); a click on a
// chain's heading flips just that chain and is remembered for the session.
const chainOverrides = new Map();
function chainsFoldedByDefault() {
	return prefs.get("stepsDefault", "open") === "folded";
}
function chainBlock(entries, live, key) {
	const steps = buildRunSteps(entries);
	if (!steps) return null;
	const node = document.createElement("article");
	node.className = `message run-chain${live ? " live" : ""}`;
	const folded = key && chainOverrides.has(key) ? chainOverrides.get(key) : chainsFoldedByDefault();
	node.classList.toggle("folded", folded);
	const head = document.createElement("div");
	head.className = "run-head";
	const label = document.createElement("span");
	label.className = "run-head-label";
	label.textContent = live ? i18n("Thinking…") : i18n("Thought process");
	if (live) {
		// Same live orb as the pending row: it keeps thinking while tools run.
		const bot = threadBots.get(activeThreadId);
		pendingOrb ??= createOrb({ size: 22, color: NAKATA_ORB_COLOR, expression: "thinking" });
		pendingOrb.setColor(bot?.color || NAKATA_ORB_COLOR);
		const running = [...(entries || [])].reverse().find((e) => e.kind === "tool" && e.status === "running");
		// Say what it is doing right now ("Running…", "Testing…"), not "Thinking".
		if (running) label.textContent = liveHeadline(running);
		pendingOrb.set(running ? exprForTool(running.name) : "thinking");
		pendingOrb.el.classList.add("pending-orb");
		head.append(pendingOrb.el, label);
	} else head.append(stepIconNode("", "think"), label);
	const toolCount = (entries || []).filter((e) => e.kind === "tool").length;
	const fold = document.createElement("span");
	fold.className = "run-fold";
	fold.textContent = toolCount ? i18n(toolCount === 1 ? "{n} step" : "{n} steps", { n: toolCount }) : "";
	head.append(fold);
	head.setAttribute("role", "button");
	head.tabIndex = 0;
	head.setAttribute("aria-expanded", String(!folded));
	const flip = () => {
		const now = !node.classList.contains("folded");
		node.classList.toggle("folded", now);
		head.setAttribute("aria-expanded", String(!now));
		if (key) chainOverrides.set(key, now);
	};
	head.addEventListener("click", flip);
	head.addEventListener("keydown", (event) => {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			flip();
		}
	});
	node.append(head, steps);
	return node;
}

// Run over: freeze its chain above the assistant message it produced.
function settleRunChain() {
	if (!runLedgerStart.has(activeThreadId)) return;
	const { chains, liveAnchor } = runChainLayout();
	if (liveAnchor >= 0) chains.set(liveAnchor, liveToolEntries());
	const list = settledChains.get(activeThreadId) ?? [];
	for (const [msgIndex, entries] of chains) {
		// The run is over: a step still marked running was cut off, not done.
		if (entries.length) list.push({ msgIndex, steps: entries.map((e) => (e.status === "running" ? { ...e, status: "stopped" } : { ...e })) });
	}
	settledChains.set(activeThreadId, list);
	runLedgerStart.delete(activeThreadId);
	runMsgStart.delete(activeThreadId);
	liveToolFrom.delete(activeThreadId);
}

// Tool events do not re-render the whole conversation; patch only the chain.
function refreshRunChain() {
	// The live tail is a status row, never the chain's host.
	const pending = findDirectMessage("pending", "live-tail");
	const tail = findDirectMessage("live-tail");
	// Every live status row (the pending row and the live tail) names what is
	// running right now; a streamed-args label (dataset.live) is left to
	// paintLiveActivity below.
	const runningNow = findLastRunningTool(state.ledger);
	for (const row of messages.children) {
		if (!row.classList.contains("message") || !row.classList.contains("pending")) continue;
		const label = findDirectChildByClass(row, "thinking-label");
		if (!label || label.dataset.live) continue;
		const idle = row === tail ? i18n("Working") : i18n("Thinking");
		label.textContent = runningNow ? liveHeadline(runningNow).replace(/…$/, "") : idle;
	}
	if (pending || tail) pendingOrb?.set(runningNow ? exprForTool(runningNow.name) : "thinking");
	paintLiveActivity();
	const liveChain = findDirectMessage("run-chain");
	const liveHeadParent = liveChain?.classList.contains("live") ? findDirectChildByClass(liveChain, "run-head") : null;
	const liveHead = liveHeadParent ? findDirectChildByClass(liveHeadParent, "run-head-label") : null;
	if (liveHead) {
		liveHead.textContent = liveHeadline(runningNow);
	}
	const entries = liveToolEntries();
	if (!entries.length) return;
	const host = pending ?? (liveChain?.classList.contains("live") ? liveChain : null);
	if (!host) return renderConversation({ keepPosition: true });
	const follow = isAtBottom();
	const old = findDirectChildByClass(host, "run-steps");
	if (old) syncRunSteps(old, entries);
	else {
		const steps = buildRunSteps(entries);
		if (steps) host.append(steps);
	}
	if (follow) conversationEl.scrollTop = conversationEl.scrollHeight;
	updateScrollLatestButton();
}

function syncPendingTimer() {
	const running = state.status === "running" || runnerOf(activeThreadId).isRunning;
	if (!running) {
		runStartedAt.delete(activeThreadId);
		settleRunChain();
	}
	const hasPending = Boolean(messages.querySelector(".message.pending"));
	if (hasPending && !pendingTimer) {
		pendingTimer = setInterval(() => {
			const time = messages.querySelector(".message.pending .thinking-time");
			const started = runStartedAt.get(activeThreadId);
			if (!time || started === undefined) return;
			time.textContent = formatElapsed(Date.now() - started);
			paintLiveActivity();
		}, 1000);
	} else if (!hasPending && pendingTimer) {
		clearInterval(pendingTimer);
		pendingTimer = null;
	}
}

const ACTION_ICONS = {
	copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/>',
	check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
	retry: '<path d="M20 11a8 8 0 1 0-2.4 5.8"/><path d="M20.5 4v6.5H14"/>',
};
function actionButton(kind, label, onClick) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "msg-action";
	button.setAttribute("aria-label", i18n(label));
	button.title = i18n(label);
	const draw = (k) => {
		button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ACTION_ICONS[k]}</svg>`;
	};
	draw(kind);
	button.addEventListener("click", () => onClick(button, draw));
	return button;
}

// Thin icon row under an assistant answer. Only controls that really work.
function messageActions(index) {
	const row = document.createElement("div");
	row.className = "msg-actions";
	const message = state.messages[index];
	row.append(
		actionButton("copy", "Copy", (button, draw) => {
			void navigator.clipboard?.writeText(message.text).then(() => {
				draw("check");
				setTimeout(() => draw("copy"), 1400);
			});
		}),
		actionButton("retry", "Try again", () => {
			if (runnerOf(activeThreadId).isRunning) return;
			for (let i = index - 1; i >= 0; i--) {
				if (state.messages[i].role === "user") {
					void run(state.messages[i].text);
					return;
				}
			}
		}),
	);
	if (document.documentElement.classList.contains("ui-signature")) {
		let storage = null;
		try { storage = window.localStorage; } catch {}
		row.append(...feedbackButtons(document, storage, {
			cwd: agentCwdFor(activeThreadId),
			sessionId: runnerById(activeThreadId)?.sessionId ?? state.sessionId,
			index,
			text: message.text,
		}, () => pushStatus("Couldn't save feedback on this device.", "warn"), (value) => onReplyFeedback(index, value, row)));
	}
	// The last answer carries the mascot, its face reading how the turn went
	// (a bot keeps its own colour and resting face for its moods).
	const bot = threadBots.get(activeThreadId);
	if (index === lastAssistantIndex() && !runnerOf(activeThreadId).isRunning) {
		replyOrb ??= createOrb({ size: 28, color: NAKATA_ORB_COLOR, expression: "neutral" });
		replyOrb.setColor(bot?.color || NAKATA_ORB_COLOR);
		replyOrb.el.classList.add("reply-orb");
		replyOrb.el.title = bot?.name ?? "Nakata";
		const asked = state.messages.slice(0, index).findLast((m) => m.role === "user")?.text ?? "";
		const face = turnFace(state.messages[index]?.text, lastTurnSteps(), asked, {
			isEditTool,
			editLanded,
			isDeniedResult,
			postHookFlagged,
		});
		// Vary only when a new answer arrives; repainting the same one keeps its face.
		const key = `${activeThreadId}:${index}`;
		if (replyOrb.el.dataset.turn !== key) {
			replyOrb.el.dataset.turn = key;
			replyOrb.el.dataset.face = varyMood(face, lastReplyFace) ?? face;
			lastReplyFace = replyOrb.el.dataset.face;
		}
		replyOrb.set(replyOrb.el.dataset.face);
		row.prepend(replyOrb.el);
	}
	// A plan is one click from running: leave Plan for the last working mode
	// and tell the agent to go ahead.
	if (index === lastAssistantIndex() && !runnerOf(activeThreadId).isRunning && permissionMode.value === "plan") {
		const go = document.createElement("button");
		go.type = "button";
		go.className = "plan-run";
		go.textContent = i18n("Run this plan");
		go.title = i18n("Leaves Plan mode and lets it make the changes");
		go.addEventListener("click", () => {
			if (runnerOf(activeThreadId).isRunning) return;
			const next = prefs.get("workMode", "acceptEdits");
			permissionMode.value = ["acceptEdits", "default", "bypassPermissions"].includes(next) ? next : "acceptEdits";
			permissionMode.dispatchEvent(new Event("change"));
			void run(i18n("Go ahead with the plan."));
		});
		row.append(go);
	}
	return row;
}

// The reading column follows new output only while the user is at its bottom;
// scrolling up to read stops the follow. Instant, never smooth: a smooth
// scroll restarted on every streamed token reads as the view bouncing.
const conversationEl = document.querySelector("#conversation");
const FOLLOW_SLACK_PX = 48;

const scrollLatestButton = document.createElement("button");
scrollLatestButton.type = "button";
scrollLatestButton.id = "scroll-to-latest";
scrollLatestButton.className = "scroll-to-latest";
scrollLatestButton.hidden = true;
scrollLatestButton.setAttribute("aria-label", i18n("Jump to latest message"));
scrollLatestButton.title = i18n("Jump to latest message");
scrollLatestButton.innerHTML =
	'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v15"/><path d="m6 13 6 6 6-6"/></svg><span></span>';
scrollLatestButton.querySelector("span").textContent = i18n("Latest message");
document.body.append(scrollLatestButton);

function isAtBottom() {
	return conversationEl.scrollHeight - conversationEl.scrollTop - conversationEl.clientHeight <= FOLLOW_SLACK_PX;
}

function updateScrollLatestButton() {
	if (!scrollLatestButton || !conversationEl) return;
	const rect = conversationEl.getBoundingClientRect();
	const hasOverflow = conversationEl.scrollHeight > conversationEl.clientHeight + FOLLOW_SLACK_PX;
	const show = hasOverflow && !isAtBottom() && rect.width > 0 && rect.height > 0;
	scrollLatestButton.hidden = !show;
	if (!show) return;
	// Keep the control inside the conversation's lower-right corner even
	// when the editor, activity rail or window width changes.
	scrollLatestButton.style.right = `${Math.max(12, window.innerWidth - rect.right + 22)}px`;
	scrollLatestButton.style.bottom = `${Math.max(12, window.innerHeight - rect.bottom + 14)}px`;
}

function jumpToLatest(smooth = true) {
	conversationEl.scrollTo({
		top: conversationEl.scrollHeight,
		behavior: smooth ? "smooth" : "auto",
	});
	if (!smooth) updateScrollLatestButton();
}

scrollLatestButton.addEventListener("click", () => jumpToLatest(false));
conversationEl.addEventListener("scroll", updateScrollLatestButton, { passive: true });
window.addEventListener("resize", updateScrollLatestButton, { passive: true });
window.addEventListener("keydown", (event) => {
	if (event.key !== "End" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
	const target = event.target;
	if (target instanceof HTMLElement && (
		target.isContentEditable ||
		/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
	)) return; // Preserve native caret/field End behavior while editing.
	event.preventDefault();
	jumpToLatest(false);
});
updateScrollLatestButton();
/** The reply being streamed: patched in place per token (patchLiveAssistant). */
let liveAssistant = null;

// Streaming paints are coalesced: a provider sends one text event per token,
// and painting each one re-ran the timeline rebuild and a full layout pass.
// One paint per frame keeps the screen just as live at a fraction of the cost.
// setTimeout (not rAF) so a backgrounded/occluded window still drains its queue
// instead of freezing a half-drawn reply.
const PAINT_INTERVAL_MS = 16;
let paintTimer = 0;
let paintTimeline = false;
let paintConversation = false;
let paintArtifacts = false;

function requestPaint({ timeline = false, conversation = false, artifacts = false } = {}) {
	paintTimeline ||= timeline;
	paintConversation ||= conversation;
	paintArtifacts ||= artifacts;
	if (paintTimer) return;
	paintTimer = setTimeout(paintNow, PAINT_INTERVAL_MS);
}

function paintNow() {
	paintTimer = 0;
	const timeline = paintTimeline;
	const conversation = paintConversation;
	const artifacts = paintArtifacts;
	paintTimeline = paintConversation = paintArtifacts = false;
	if (timeline) renderTimeline();
	if (conversation && !patchLiveAssistant()) renderConversation({ keepPosition: true });
	if (artifacts) renderArtifacts();
}

/** Apply a queued paint immediately — the terminal/steer/tool paths and the
 *  run's completion both read the DOM and must see the latest text. */
function flushPaint() {
	if (!paintTimer) return;
	clearTimeout(paintTimer);
	paintTimer = 0;
	paintNow();
}

let timelineDirty = false;

function renderConversation({ keepPosition = false } = {}) {
	const follow = !keepPosition || isAtBottom();
	const prevTop = conversationEl.scrollTop;
	liveAssistant = null;
	intro.hidden = state.messages.length > 0;
	messages.replaceChildren();
	const runningNow = state.status === "running" || runnerOf(activeThreadId).isRunning;
	if (!runningNow) settleRunChain();
	else ensureRunStart();
	const { chains: runChains, liveAnchor } = runningNow ? runChainLayout() : { chains: new Map(), liveAnchor: -1 };
	const settled = settledChains.get(activeThreadId) ?? [];
	for (const [i, message] of state.messages.entries()) {
		const done = settled.find((c) => c.msgIndex === i);
		const chain =
			i === liveAnchor ? chainBlock(liveToolEntries(), true, `${activeThreadId}:live`)
			: runChains.has(i) ? chainBlock(runChains.get(i), false, `${activeThreadId}:${i}`)
			: done ? chainBlock(done.steps, false, `${activeThreadId}:${i}`)
			: null;
		if (chain) messages.append(chain);
		const node = document.createElement("article");
		node.className = `message ${message.role}`;
		node.dataset.msgIndex = String(i);
		// Errors render normalized user-facing copy; the raw text stays
		// reachable through the message's expand surface.
		const isError = message.role === "error";
		if (isError) {
			node.textContent = normalizeError(message.text);
			// The heading says what happened; only a real Stop reads "Stopped".
			node.dataset.label = errorLabel(message.text);
			node.classList.add("expandable");
			node.title = i18n("Click to show the full error");
			node.addEventListener("click", () => {
				const detail = node.querySelector(".message-detail");
				if (!detail) {
					const pre = document.createElement("pre");
					pre.className = "message-detail";
					pre.textContent = message.text;
					node.append(pre);
				} else {
					detail.remove();
				}
			});
			// The last error of an idle thread offers a one-click retry of the
			// prompt that failed (same as an answer's Try again).
			if (!runningNow && i === state.messages.length - 1) {
				const row = document.createElement("div");
				row.className = "msg-actions error-actions";
				const rerun = () => {
					if (runnerOf(activeThreadId).isRunning) return;
					for (let k = i - 1; k >= 0; k--) {
						if (state.messages[k].role === "user") return void run(state.messages[k].text);
					}
				};
				const pill = (kind, label, onClick) => {
					const button = actionButton(kind, label, onClick);
					const text = document.createElement("span");
					text.textContent = label;
					button.append(text);
					return button;
				};
				row.addEventListener("click", (event) => event.stopPropagation());
				// No credit / bad key: the account behind this model cannot
				// answer, so lead with switching models rather than a futile retry.
				const kind = errorKind(message.text);
				if (kind === "credit" || kind === "auth") {
					const botModel = threadBots.get(activeThreadId)?.model?.trim();
					const alt = alternateModel(threadModel(activeThreadId));
					if (alt) {
						const withAlt = pill("retry", botModel ? i18n("Retry once with {model}", { model: alt }) : i18n("Retry with {model}", { model: alt }), () => {
							// A bot keeps its own model; only this retry uses another.
							if (botModel) settingsChrome.setModelOverride(activeThreadId, alt);
							else pickModel(alt);
							rerun();
						});
						withAlt.classList.add("primary");
						row.append(withAlt);
					}
					row.append(pill("retry", i18n("Choose model…"), () => {
						const botModelNow = threadBots.get(activeThreadId)?.model?.trim();
						openModelMenu((picked) => {
							if (botModelNow && picked) settingsChrome.setModelOverride(activeThreadId, picked);
							rerun();
						});
					}));
				}
				// One provider overloaded: another provider usually answers now.
				if (kind === "busy") {
					const botModel = threadBots.get(activeThreadId)?.model?.trim();
					const alt = alternateModel(threadModel(activeThreadId));
					if (alt) {
						row.append(pill("retry", botModel ? i18n("Retry once with {model}", { model: alt }) : i18n("Retry with {model}", { model: alt }), () => {
							if (botModel) settingsChrome.setModelOverride(activeThreadId, alt);
							else pickModel(alt);
							rerun();
						}));
					}
				}
				row.append(pill("retry", i18n("Try again"), rerun));
				node.append(row);
			}
		} else if (message.role === "assistant") {
			// Real DOM nodes (never innerHTML): assistant text is untrusted.
			if (!runningNow || i !== state.messages.length - 1) {
				node.append(renderMarkdown(message.text));
				node.append(messageActions(i));
			} else {
				// The live reply renders through the incremental streamer so a
				// token only re-parses the unfinished tail block below it.
				const stream = createStreamingMarkdown();
				stream.update(message.text);
				node.append(stream.node);
				liveAssistant = { node, count: state.messages.length, stream };
			}
		} else {
			fillUserMessage(node, message.text);
		}
		messages.append(node);
	}
	// Prompts waiting behind the running task show at once, quietly marked.
	for (const queued of queueOf(threads, activeThreadId)) {
		const node = document.createElement("article");
		node.className = "message user queued";
		fillUserMessage(node, typeof queued === "string" ? queued : (queued?.prompt ?? ""));
		messages.append(node);
	}
	// While a run is active and the assistant has not yet produced its first
	// token, show a live "working" placeholder so the user sees the run is
	// alive instead of staring at a frozen composer. The first streamed text
	// event replaces this placeholder with the real assistant message.
	if (
		state.status === "running" ||
		runnerOf(activeThreadId).isRunning
	) {
		ensureRunStart();
		const last = state.messages[state.messages.length - 1];
		const awaitingAssistant = !last || last.role !== "assistant";
		if (awaitingAssistant) {
			messages.append(renderPendingIndicator());
		} else {
			// The model already wrote some text, but the run goes on (more tools,
			// more text). Keep a compact live row at the very bottom so it is
			// always obvious the run is still working, and on what.
			messages.append(renderLiveTail());
		}
	}
	syncPendingTimer();
	conversationEl.scrollTop = follow ? conversationEl.scrollHeight : prevTop;
	updateScrollLatestButton();
}

// A streamed token only changes the reply being written: patch that one node's
// stream instead of re-parsing the whole conversation Markdown on every token.
function patchLiveAssistant() {
	const last = state.messages[state.messages.length - 1];
	if (!liveAssistant?.node.isConnected || !liveAssistant.stream || last?.role !== "assistant" || state.messages.length !== liveAssistant.count) {
		return false;
	}
	const follow = isAtBottom();
	liveAssistant.stream.update(last.text);
	if (follow) conversationEl.scrollTop = conversationEl.scrollHeight;
	updateScrollLatestButton();
	return true;
}

// "+" menu. Every row does something real: the file picker, a slash command
// the CLI implements, a search prompt, or a jump to the artifacts view.
const PLUS_ITEMS = [
	{ name: "Add photos & files", hint: "Upload from computer", act: () => attachInput.click() },
	{ name: "Add reference images", hint: "Label as model, product, pose or style", act: () => referenceInput.click() },
	{ name: "Web search", hint: "Find real-time info", fill: "Search the web for " },
	{ name: "Review pull request", hint: "Run /review-pr", fill: "/review-pr " },
	{ name: "Security review", hint: "Run /security-review", fill: "/security-review" },
	{ name: "Commit changes", hint: "Run /commit", fill: "/commit" },
	{
		name: "Artifacts",
		hint: "Browse generated files",
		act: () => document.querySelector('.nav-btn[data-view="artifacts"]')?.click(),
	},
];
const plusMenu = document.querySelector("#plus-menu");
function closePlusMenu() {
	if (plusMenu) plusMenu.hidden = true;
}
function togglePlusMenu() {
	if (!plusMenu) return;
	if (!plusMenu.hidden) return closePlusMenu();
	plusMenu.replaceChildren();
	for (const item of PLUS_ITEMS) {
		const row = document.createElement("button");
		row.type = "button";
		row.className = "plus-item";
		row.setAttribute("role", "menuitem");
		const name = document.createElement("span");
		name.className = "plus-name";
		name.textContent = item.name;
		const hint = document.createElement("span");
		hint.className = "plus-hint";
		hint.textContent = item.hint;
		row.append(name, hint);
		row.addEventListener("click", () => {
			closePlusMenu();
			if (item.act) item.act();
			else {
				input.value = item.fill;
				input.focus();
				input.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		plusMenu.append(row);
	}
	plusMenu.hidden = false;
}
document.addEventListener("click", (event) => {
	if (plusMenu && !plusMenu.hidden && !event.target.closest("#plus-menu, #attach-button")) closePlusMenu();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") closePlusMenu();
});
document.querySelector("#plan-close")?.addEventListener("click", () => {
	const entry = [...state.ledger]
		.reverse()
		.find((e) => e.kind === "tool" && e.name === "TodoWrite" && Array.isArray(e.input?.todos));
	dismissedPlan = entry ? JSON.stringify(entry.input.todos) : null;
	renderPlan();
});

// Plan panel: the thread's latest TodoWrite list (or plan), struck through
// as items complete. Hidden until the agent has written one.
// The Plan card can be closed; a changed list brings it back.
let dismissedPlan = null;
let lastPlanTodosRef = null;
let lastPlanDismissed = null;
let lastPlanLedgerRef = null;
let cachedPlanCard = null;
let cachedPlanList = null;
function renderPlan() {
	if (!cachedPlanCard || !cachedPlanCard.isConnected) cachedPlanCard = document.querySelector("#plan-card");
	if (!cachedPlanList || !cachedPlanList.isConnected) cachedPlanList = document.querySelector("#plan-list");
	const card = cachedPlanCard;
	const list = cachedPlanList;
	if (!card || !list) return;
	if (lastPlanLedgerRef === state.ledger && lastPlanDismissed === dismissedPlan) return;
	lastPlanLedgerRef = state.ledger;
	let entry = null;
	for (let i = state.ledger.length - 1; i >= 0; i--) {
		const e = state.ledger[i];
		if (e.kind === "tool" && e.name === "TodoWrite" && Array.isArray(e.input?.todos)) {
			entry = e;
			break;
		}
	}
	if (!entry || entry.input.todos.length === 0) {
		card.hidden = true;
		if (list.childNodes.length) list.replaceChildren();
		lastPlanTodosRef = null;
		lastPlanDismissed = dismissedPlan;
		return;
	}
	if (lastPlanTodosRef === entry.input.todos && lastPlanDismissed === dismissedPlan) return;
	lastPlanTodosRef = entry.input.todos;
	lastPlanDismissed = dismissedPlan;
	list.replaceChildren();
	card.hidden = dismissedPlan === JSON.stringify(entry.input.todos);
	if (card.hidden) return;
	for (const todo of entry.input.todos) {
		const li = document.createElement("li");
		li.className = `plan-item ${todo.status === "completed" ? "done" : todo.status === "in_progress" ? "doing" : ""}`;
		li.textContent = todo.content ?? todo.activeForm ?? "";
		list.append(li);
	}
}

let ledgerRenderedThread = null;
const ledgerRowsByKey = new Map();
let ledgerPrevEntries = [];
let ledgerPrevRows = [];
let ledgerEmptyShown = false;

function formatFeedDetail(entry) {
	const parts = [];
	if (entry.input && Object.keys(entry.input).length) {
		parts.push(`in  ${JSON.stringify(entry.input, null, 2)}`);
	}
	if (typeof entry.result === "string" && entry.result) {
		parts.push(`out ${entry.result.slice(0, 2000)}`);
	}
	return parts.join("\n");
}

function bindLedgerExpandable(row) {
	if (row._expandBound) return;
	row._expandBound = true;
	const toggleRow = () => {
		const expanded = !row.classList.contains("expanded");
		row.classList.toggle("expanded", expanded);
		row.setAttribute("aria-expanded", String(expanded));
		const detail = row._detailEl;
		if (detail) {
			if (expanded && row._detailDirty) {
				detail.textContent = formatFeedDetail(row._ledgerEntry);
				row._detailDirty = false;
			}
			detail.hidden = !expanded;
		}
	};
	row.addEventListener("click", toggleRow);
	row.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		toggleRow();
	});
}

function patchLedgerToolRow(row, entry) {
	const activity = activityState(entry.name, entry.input);
	const wasExpanded = row.classList.contains("expanded");
	const hasDetail = Boolean(entry.result || (entry.input && Object.keys(entry.input).length));
	row.className = `feed-tool${entry.status === "running" ? " running" : ""}${entry.isError ? " error" : ""}${hasDetail ? " expandable" : ""}${wasExpanded ? " expanded" : ""}`;
	row.dataset.toolId = entry.id ?? "";
	row.dataset.toolName = entry.name ?? "";
	row.dataset.status = entry.status;
	row.dataset.activity = activity;
	row._stateEl.textContent = entry.status === "running" ? "●" : entry.isError ? "✕" : "✓";
	row._lineEl.textContent = toolLine(entry.name, entry.input);
	row._summaryEl.textContent = entry.status === "running" ? `${activity}…` : toolResultSummary(entry);

	if (row._prevInput !== entry.input) {
		const delta = editDelta(entry.input);
		if (delta && (delta.added || delta.removed)) {
			if (!row._deltaEl) {
				row._deltaEl = document.createElement("span");
				row._deltaEl.className = "feed-delta";
				if (row._detailEl) row.insertBefore(row._deltaEl, row._detailEl);
				else row.append(row._deltaEl);
			}
			row._deltaEl.textContent = editDelta.format(delta);
		} else if (row._deltaEl) {
			row._deltaEl.remove();
			row._deltaEl = null;
		}
		row._prevInput = entry.input;
	}

	row._ledgerEntry = entry;
	if (hasDetail) {
		row.tabIndex = 0;
		row.setAttribute("role", "button");
		row.setAttribute("aria-expanded", String(wasExpanded));
		bindLedgerExpandable(row);
		if (!row._detailEl) {
			const detail = document.createElement("pre");
			detail.className = "feed-detail";
			detail.hidden = !wasExpanded;
			row._detailEl = detail;
			row.append(detail);
		}
		if (wasExpanded) {
			row._detailEl.textContent = formatFeedDetail(entry);
			row._detailDirty = false;
		} else {
			row._detailDirty = true;
		}
	} else if (row._detailEl) {
		row._detailEl.remove();
		row._detailEl = null;
		row._detailDirty = false;
		row.removeAttribute("role");
		row.removeAttribute("aria-expanded");
	}
}

function createLedgerRow(entry) {
	const row = document.createElement("div");
	if (entry.kind === "tool") {
		const stateEl = document.createElement("span");
		stateEl.className = "feed-state";
		const line = document.createElement("span");
		line.className = "feed-line";
		const summary = document.createElement("span");
		summary.className = "feed-summary";
		row.append(stateEl, line, summary);
		row._stateEl = stateEl;
		row._lineEl = line;
		row._summaryEl = summary;
		row._deltaEl = null;
		row._detailEl = null;
		row._detailDirty = false;
		row._prevInput = undefined;
		patchLedgerToolRow(row, entry);
	} else {
		row.className = "feed-verify";
		const stateEl = document.createElement("span");
		stateEl.className = "feed-state";
		stateEl.textContent = "✓";
		const line = document.createElement("span");
		line.className = "feed-line";
		line.textContent = `Verified · ${entry.verdict}`;
		const summary = document.createElement("span");
		summary.className = "feed-summary";
		summary.textContent = entry.evidence ?? "";
		row.append(stateEl, line, summary);
		row._lineEl = line;
		row._summaryEl = summary;
		row._ledgerEntry = entry;
	}
	return row;
}

function renderLedger() {
	renderPlan();
	if (state.ledger.length === 0) {
		ledgerRowsByKey.clear();
		ledgerPrevEntries = [];
		ledgerPrevRows = [];
		ledgerRenderedThread = activeThreadId;
		if (!ledgerEmptyShown) {
			const p = document.createElement("p");
			p.id = "proof-state";
			p.textContent = state.status === "idle" ? "Ready for instruction" : "Running";
			const small = document.createElement("small");
			small.id = "proof-detail";
			small.textContent = "Tool calls and verification land here as they happen.";
			ledgerItems.replaceChildren(p, small);
			ledgerEmptyShown = true;
		} else {
			const p = ledgerItems.firstChild;
			if (p) p.textContent = state.status === "idle" ? "Ready for instruction" : "Running";
		}
		return;
	}

	if (ledgerEmptyShown || ledgerRenderedThread !== activeThreadId) {
		ledgerItems.replaceChildren();
		ledgerRowsByKey.clear();
		ledgerPrevEntries = [];
		ledgerPrevRows = [];
		ledgerEmptyShown = false;
		ledgerRenderedThread = activeThreadId;
	}

	// O(1) incremental fast-path when state.ledger only appended 1 or settled 1 in-place
	const n = state.ledger.length;
	const pn = ledgerPrevEntries.length;
	if (pn > 0 && n === pn) {
		let firstDiff = -1;
		let multiDiff = false;
		for (let i = n - 1; i >= 0; i--) {
			if (state.ledger[i] !== ledgerPrevEntries[i]) {
				if (firstDiff !== -1) { multiDiff = true; break; }
				firstDiff = i;
			}
		}
		if (!multiDiff) {
			if (firstDiff !== -1) {
				const entry = state.ledger[firstDiff];
				const row = ledgerPrevRows[firstDiff];
				if (row && (entry.kind === "tool" || entry.kind === "verification")) {
					if (entry.kind === "tool") patchLedgerToolRow(row, entry);
					else {
						row._lineEl.textContent = `Verified · ${entry.verdict}`;
						row._summaryEl.textContent = entry.evidence ?? "";
						row._ledgerEntry = entry;
					}
					ledgerPrevEntries[firstDiff] = entry;
				}
			}
			return;
		}
	} else if (pn > 0 && n === pn + 1 && state.ledger[0] === ledgerPrevEntries[0] && state.ledger[pn - 1] === ledgerPrevEntries[pn - 1]) {
		let prefixOk = true;
		for (let i = pn - 2; i > 0; i--) {
			if (state.ledger[i] !== ledgerPrevEntries[i]) { prefixOk = false; break; }
		}
		if (prefixOk) {
			const entry = state.ledger[pn];
			if (entry.kind === "tool" || entry.kind === "verification") {
				const baseKey = entry.kind === "tool" ? (entry.id ? `t:${entry.id}` : `t-idx:${pn}`) : `v:${pn}`;
				let key = baseKey;
				if (ledgerRowsByKey.has(key)) {
					let d = 1;
					while (ledgerRowsByKey.has(`${baseKey}#${d}`)) d++;
					key = `${baseKey}#${d}`;
				}
				const row = createLedgerRow(entry);
				ledgerRowsByKey.set(key, row);
				ledgerItems.append(row);
				ledgerPrevEntries.push(entry);
				ledgerPrevRows.push(row);
			} else {
				ledgerPrevEntries.push(entry);
				ledgerPrevRows.push(null);
			}
			return;
		}
	}

	const desiredRows = [];
	const nextPrevEntries = [];
	const nextPrevRows = [];
	const seenKeys = new Set();
	const dupCounts = new Map();
	for (let i = 0; i < state.ledger.length; i++) {
		const entry = state.ledger[i];
		if (entry.kind !== "tool" && entry.kind !== "verification") {
			nextPrevEntries.push(entry);
			nextPrevRows.push(null);
			continue;
		}
		const baseKey = entry.kind === "tool"
			? (entry.id ? `t:${entry.id}` : `t-idx:${i}`)
			: `v:${i}`;
		const dup = dupCounts.get(baseKey) ?? 0;
		dupCounts.set(baseKey, dup + 1);
		const key = dup === 0 ? baseKey : `${baseKey}#${dup}`;
		seenKeys.add(key);

		let row = ledgerRowsByKey.get(key);
		if (row) {
			if (row._ledgerEntry !== entry) {
				if (entry.kind === "tool") patchLedgerToolRow(row, entry);
				else {
					row._lineEl.textContent = `Verified · ${entry.verdict}`;
					row._summaryEl.textContent = entry.evidence ?? "";
					row._ledgerEntry = entry;
				}
			}
		} else {
			row = createLedgerRow(entry);
			ledgerRowsByKey.set(key, row);
		}
		desiredRows.push(row);
		nextPrevEntries.push(entry);
		nextPrevRows.push(row);
	}

	for (const k of ledgerRowsByKey.keys()) {
		if (!seenKeys.has(k)) ledgerRowsByKey.delete(k);
	}
	ledgerPrevEntries = nextPrevEntries;
	ledgerPrevRows = nextPrevRows;
	reconcileChildren(ledgerItems, desiredRows);
}

/** Load a binary image file and set it as the card thumbnail's data: src. */
async function loadThumbnail(path, img) {
	try {
		const b64 = await invoke("read_file_b64", { cwd: agentCwdFor(activeThreadId), path });
		img.src = `data:${imageMime(path)};base64,${b64}`;
	} catch {
		img.classList.add("thumb-missing");
		img.alt = "Image unavailable";
	}
}

/** Open a file artifact with the OS default app (images, binaries). */
async function openFileWithOs(path) {
	try {
		await invoke("open_file", { cwd: agentCwdFor(activeThreadId), path });
	} catch (error) {
		pushStatus(error instanceof Error ? error.message : String(error), "warn");
	}
}

/** Open a link artifact in the default browser. */
async function openUrl(url) {
	try {
		await invoke("open_url", { url });
	} catch (error) {
		pushStatus(error instanceof Error ? error.message : String(error), "warn");
	}
}

/** A link the assistant shared, opened in the default browser. */
function linkCard(link) {
	const card = document.createElement("div");
	card.className = "artifact-item artifact-link";
	const button = document.createElement("button");
	button.type = "button";
	button.className = "artifact-link-button";
	button.setAttribute("aria-label", `Open ${link.url}`);
	const icon = document.createElement("span");
	icon.className = "link-icon";
	icon.textContent = "↗";
	const label = document.createElement("span");
	label.className = "a-name";
	// A bare autolinked URL has itself as its label: name it by its site
	// instead of printing the same URL twice.
	let shown = link.label;
	if (!shown || shown === link.url) {
		try {
			const u = new URL(link.url);
			shown = `${u.hostname.replace(/^www\./, "")}${u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : ""}`;
		} catch {
			shown = link.url;
		}
	}
	label.textContent = shown;
	const url = document.createElement("span");
	url.className = "a-path";
	url.textContent = link.url;
	button.append(icon, label, url);
	button.addEventListener("click", () => void openUrl(link.url));
	card.append(button);
	return card;
}

function artifactCard(path) {
	const card = document.createElement("div");
	card.className = "artifact-item";

	// Image artifacts (binary content the editor cannot show) render a real
	// thumbnail from file bytes and open with the OS default app.
	if (isImagePath(path)) {
		card.classList.add("artifact-image");
		const thumb = document.createElement("img");
		thumb.className = "artifact-thumb";
		thumb.alt = artifactName(path);
		thumb.title = path;
		thumb.addEventListener("click", () => void openFileWithOs(path));
		const name = document.createElement("span");
		name.className = "a-name";
		name.textContent = artifactName(path);
		const full = document.createElement("span");
		full.className = "a-path";
		full.textContent = path;
		card.append(thumb, name, full);
		void loadThumbnail(path, thumb);
		return card;
	}

	const head = document.createElement("button");
	head.type = "button";
	head.className = "artifact-head";
	head.setAttribute("aria-label", document.documentElement.classList.contains("ui-signature") && /\.(md|html?)$/i.test(path) ? `Preview ${path}` : `Open ${path} in the editor`);
	const i = document.createElement("i");
	const name = document.createElement("span");
	name.className = "a-name";
	name.textContent = artifactName(path);
	const full = document.createElement("span");
	full.className = "a-path";
	full.textContent = path;
	head.append(i, name, full);
	head.addEventListener("click", () => {
		if (document.documentElement.classList.contains("ui-signature") && /\.(md|html?)$/i.test(path)) void previewAgentFile(path);
		else void openFile(path, artifactName(path));
	});
	card.append(head);

	// Diff review body: shown once both snapshots exist and differ.
	const entry = review.get(path);
	if (entry && reviewable(review, path)) {
		const { diff: diffText, added, removed } = unifiedDiffWithSummary(path, entry.before, entry.after);
		const body = document.createElement("div");
		body.className = "artifact-body";

		const summary = document.createElement("div");
		summary.className = "artifact-summary";
		const delta = document.createElement("span");
		delta.className = "artifact-delta";
		delta.textContent = `+${added} −${removed}`;
		const status = document.createElement("span");
		status.className = `artifact-status ${entry.status}`;
		status.textContent = entry.status.toUpperCase();
		summary.append(delta, status);
		body.append(summary);

		const diff = document.createElement("pre");
		diff.className = "artifact-diff";
		diff.textContent = diffText;
		body.append(diff);

		const actions = document.createElement("div");
		actions.className = "artifact-actions";
		if (entry.status === "pending") {
			actions.append(
				artifactActionButton(i18n("Accept"), "accept", () =>
					void decideArtifact(path, "accept"),
				),
				artifactActionButton(i18n("Reject"), "reject", () =>
					void decideArtifact(path, "reject"),
				),
			);
		} else {
			actions.append(
				artifactActionButton(i18n("Undo"), "undo", () =>
					void decideArtifact(path, "undo"),
				),
			);
		}
		body.append(actions);
		card.append(body);
	}

	return card;
}

function artifactActionButton(label, kind, onClick) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = `artifact-action ${kind}`;
	button.textContent = label;
	button.addEventListener("click", onClick);
	return button;
}

/** Apply an accept/reject/undo decision: update the review state, then persist
 *  the chosen content to disk so the decision really lands. Accept keeps the
 *  agent's new content; reject writes the pre-run snapshot back; undo restores
 *  the agent's content for a rejected file and clears the decision for an
 *  accepted one. */
async function decideArtifact(path, decision) {
	const entry = review.get(path);
	if (!entry) return;
	// The agent's content is already on disk, so Accept (and undoing an
	// Accept) only records the decision. Writing it again would clobber any
	// change made since — a later run, or the user's own edit.
	const content = decision === "reject" ? entry.before : decision === "undo" && entry.status === "rejected" ? entry.after : null;
	if (content !== null) {
		try {
			await writeAgentFile(activeThreadId, path, content);
		} catch (error) {
			showToast(`Couldn't ${decision === "reject" ? "restore" : "rewrite"} ${artifactName(path)}: ${String(error).slice(0, 120)}`);
			return;
		}
	}
	review = decision === "accept" ? reviewAccept(review, path) : decision === "reject" ? reviewReject(review, path) : reviewUndo(review, path);
	// Keep the open editor tab in sync with the persisted content.
	explorerEditor.syncPersistedFile(path, content);
	syncActiveSlot();
	renderArtifacts();
}

function renderArtifacts() {
	artifactList.replaceChildren();
	const { files, links } = filterArtifacts(artifacts, artifactLinks, artifactQuery);
	if (files.length === 0 && links.length === 0) {
		const p = document.createElement("p");
		p.className = "artifact-empty";
		p.textContent = artifactQuery
			? i18n("No artifacts match the search.")
			: i18n("Nothing in this chat yet. Files the agent touches, images it produces and links it shares land here; open a past chat to see its own.");
		artifactList.append(p);
		return;
	}
	for (const path of files) {
		artifactList.append(artifactCard(path));
	}
	for (const link of links) {
		artifactList.append(linkCard(link));
	}
}

/** Capture the pre-edit snapshot for a freshly touched file: the tool_call
 *  event arrives before the tool runs, so reading from disk here yields the
 *  true "before" content for the review diff. Applies to the thread that
 *  owns the run so a background tab still gets its diff. */
async function captureBeforeFor(threadId, path) {
	const tab = threads.tabs.find((t) => t.id === threadId);
	if (!tab || tab.review.has(path)) return;
	// File does not exist yet (a Write creating a new file): the before
	// content is empty so the diff shows a full-file addition.
	const content = await readAgentFile(threadId, path);
	// Re-read the slot AFTER the await: earlier async captures for other files
	// may have landed meanwhile, and building from the stale snapshot taken
	// before the await would silently drop their entries.
	const current = threads.tabs.find((t) => t.id === threadId);
	if (!current || current.review.has(path)) return;
	const nextReview = reviewBefore(current.review, path, content);
	threads = updateThread(threads, threadId, { review: nextReview });
	if (threadId === activeThreadId) {
		review = nextReview;
		renderArtifacts();
	}
}

/** Read the post-run content for every touched file in a thread and attach it
 *  to its review state so diffs can render. */
async function captureAfterFor(threadId) {
	const tab = threads.tabs.find((t) => t.id === threadId);
	if (!tab) return;
	let nextReview = tab.review;
	for (const path of tab.artifacts) {
		if (!nextReview.has(path)) continue;
		// Deleted during the run reads as "" (after content is empty). Files
		// outside the workspace read from their own folder, as the before
		// snapshot did — a plain read failed and showed every line as removed.
		nextReview = reviewAfter(nextReview, path, await readAgentFile(threadId, path));
	}
	threads = updateThread(threads, threadId, { review: nextReview });
	if (threadId === activeThreadId) {
		review = nextReview;
		renderArtifacts();
	}
}

function resizeInput() {
	input.style.height = "auto";
	input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

// ---- Onboarding (M5) -------------------------------------------------------

function completeOnboarding() {
	const path = onboardingWorkspace.value.trim() || "~";
	workspace.value = path;
	settingsWorkspace.value = path;
	prefs.set("workspace", path);
	prefs.set("onboarded", "1");
	onboarding.hidden = true;
	markActiveProject();
	void loadRoot();
	void loadSessions();
	input.focus();
}

// The placeholder title is shown in the interface language but kept in its
// English form (dataset.raw) because the code compares against UNTITLED.
function setTitle(title) {
	const shown = title === UNTITLED ? i18n(UNTITLED) : title;
	threadTitle.dataset.raw = title;
	threadTitle.textContent = shown;
	sessionTitle.textContent = shown;
}
function rawTitle() {
	return threadTitle.dataset.raw ?? threadTitle.textContent;
}

const fillUserMessage = (node, text) => composerMedia.fillUserMessage(node, text);
const renderAttachmentRow = () => composerMedia.renderAttachmentRow();

function syncSuggestionPills() {
	suggestionPills.hidden = state.status === "running" || input.value.trim() !== "";
}

function setupSuggestions() {
	suggestionPills.addEventListener("click", (event) => {
		const button = event.target.closest(".suggestion-pill");
		if (!button) return;
		input.value = button.dataset.suggestion ?? "";
		resizeInput();
		syncSuggestionPills();
		input.focus();
	});
	input.addEventListener("input", syncSuggestionPills);
}

function pushStatus(text, tone = "info") {
	statusLog = [{ text, tone }, ...statusLog].slice(0, 6);
	renderComposerStatus();
}

function renderComposerStatus() {
	composerStatus.replaceChildren();
	composerStatus.hidden = statusLog.length === 0;
	for (const line of statusLog) {
		const row = document.createElement("div");
		row.className = `status-line ${line.tone}`;
		const dot = document.createElement("span");
		dot.className = "status-dot";
		row.append(dot);
		const text = document.createElement("span");
		text.className = "status-text";
		text.textContent = line.text;
		row.append(text);
		composerStatus.append(row);
	}
}

// ---- Agent questions (AskUserQuestion over --ask-stdin) --------------------
// The run is blocked inside the CLI until the question is answered or
// dismissed; questions arrive one at a time, the queue is only a safety net.

let askState = null;
const askQueue = [];

function renderAsk() {
	// The live status follows the card: "Waiting for your approval" while it
	// is open, back to what is running once it is answered.
	queueMicrotask(() => {
		paintLiveActivity();
		refreshRunChain();
	});
	if (!askState) {
		askCard.hidden = true;
		return;
	}
	askCard.hidden = false;
	const perm = parsePermission(askState);
	askCard.classList.toggle("ask-permission", Boolean(perm));
	if (perm) {
		// A readable permission prompt: what tool, why, and exactly what it runs.
		askHead.textContent = i18n("Permission · {tool}", { tool: perm.tool });
		askQuestion.replaceChildren();
		const title = document.createElement("div");
		title.className = "perm-title";
		title.textContent = perm.description || i18n("Allow {tool} to run this?", { tool: perm.tool });
		askQuestion.append(title);
		if (perm.detail) {
			const code = document.createElement("pre");
			code.className = `perm-detail perm-${perm.kind}`;
			code.textContent = perm.detail;
			askQuestion.append(code);
		}
		if (perm.why) {
			const why = document.createElement("div");
			why.className = "perm-why";
			why.textContent = i18n(perm.why);
			askQuestion.append(why);
		}
		const meta = [...perm.meta, ...(perm.truncated ? ["preview cut"] : [])];
		if (meta.length) {
			const chips = document.createElement("div");
			chips.className = "perm-meta";
			for (const m of meta) {
				const chip = document.createElement("span");
				chip.textContent = m;
				chips.append(chip);
			}
			askQuestion.append(chips);
		}
	} else {
		askHead.textContent = askState.header || "Question from the agent";
		askQuestion.textContent = askState.question;
	}
	askHint.textContent = askState.multi
		? i18n("1-9 / Space toggle · ↑/↓ move · Enter answer · Esc dismiss")
		: i18n("1-9 pick · ↑/↓ move · Enter answer · Esc dismiss");
	askOptions.replaceChildren();
	askState.options.forEach((option, index) => {
		const row = document.createElement("button");
		row.type = "button";
		row.className = "ask-opt";
		if (index === askState.sel) row.classList.add("sel");
		if (askState.picked.includes(index)) row.classList.add("picked");
		row.setAttribute("role", "option");
		const key = document.createElement("span");
		key.className = "ask-key";
		key.textContent = String(index + 1);
		const label = document.createElement("span");
		label.className = "ask-label";
		// Displayed in the interface language; the answer keeps the CLI's label.
		label.textContent = option.label.startsWith(RUN_ALLOW_PREFIX)
			? i18n("Allow for this run: {tool}", { tool: option.label.slice(RUN_ALLOW_PREFIX.length) })
			: i18n(option.label);
		row.append(key, label);
		if (option.description) {
			const desc = document.createElement("span");
			desc.className = "ask-desc";
			const runTool = option.label.startsWith(RUN_ALLOW_PREFIX) ? option.label.slice(RUN_ALLOW_PREFIX.length) : null;
			desc.textContent = runTool ? i18n("Don't ask again for {tool} until this run ends.", { tool: runTool }) : i18n(option.description);
			row.append(desc);
		}
		row.addEventListener("click", () => {
			if (!askState) return;
			if (askState.multi) {
				askState = togglePick(askState, index);
				renderAsk();
			} else {
				void sendAsk({ answers: answersFor(askState, index) });
			}
		});
		askOptions.append(row);
	});
	// Like the CLI: a question also takes an answer of the user's own words.
	if (!perm) {
		const own = document.createElement("label");
		own.className = "ask-opt ask-own";
		const key = document.createElement("span");
		key.className = "ask-key";
		key.textContent = "✎";
		const field = document.createElement("input");
		field.type = "text";
		field.className = "ask-own-input";
		field.placeholder = askState.multi ? i18n("Add your own answer…") : i18n("Or type your own answer…");
		field.value = askState.ownText ?? "";
		field.addEventListener("input", () => {
			if (askState) askState.ownText = field.value;
		});
		field.addEventListener("keydown", (event) => {
			// Typing here must not pick options (1-9) or move the selection.
			event.stopPropagation();
			if (event.key === "Enter" && field.value.trim() && !event.isComposing) {
				event.preventDefault();
				if (askState) void sendAsk({ answers: withOwnAnswer(askState, field.value) });
			} else if (event.key === "Escape") {
				event.preventDefault();
				field.blur();
				askCard.focus();
			}
		});
		own.append(key, field);
		askOptions.append(own);
	}
}

// "Allow <Tool> for this run": the user's explicit opt-in to stop being asked
// for the same tool until the run ends. Kept per run, never persisted.
const runToolAllow = new Map();
const RUN_ALLOW_PREFIX = "Allow for this run: ";
// "Stop asking": allow this one, switch the composer to Bypass (kept as the
// default for new runs) and let the rest of this run through without asking.
const STOP_ASKING = "Stop asking (switch to Bypass)";
const bypassRuns = new Set();
function showAsk(ask) {
	const perm = parsePermission(ask);
	if (perm) {
		if (bypassRuns.has(ask.runId) || runToolAllow.get(ask.runId)?.has(perm.tool)) {
			void invoke("answer_question", { runId: ask.runId, questionId: ask.id, answers: ["Allow once"] }).catch(() => {});
			return;
		}
		const at = ask.options.findIndex((o) => o.label === "Allow once");
		if (at >= 0 && !ask.options.some((o) => o.label.startsWith(RUN_ALLOW_PREFIX))) {
			ask = {
				...ask,
				options: [
					...ask.options.slice(0, at + 1),
					{ label: `${RUN_ALLOW_PREFIX}${perm.tool}`, description: `Don't ask again for ${perm.tool} until this run ends.` },
					{ label: STOP_ASKING, description: "Every tool runs without asking, from now on. Change it back in the mode menu." },
					...ask.options.slice(at + 1),
				],
			};
		}
	}
	if (askState) {
		askQueue.push(ask);
		return;
	}
	askState = ask;
	renderAsk();
	askCard.focus();
}

async function sendAsk(payload) {
	const ask = askState;
	if (!ask) return;
	askState = null;
	renderAsk();
	if (payload.answers?.includes(STOP_ASKING)) {
		bypassRuns.add(ask.runId);
		payload = { ...payload, answers: ["Allow once"] };
		if (permissionMode.value !== "chat" && permissionMode.value !== "bypassPermissions") {
			permissionMode.value = "bypassPermissions";
			permissionMode.dispatchEvent(new Event("change"));
		}
		for (let i = askQueue.length - 1; i >= 0; i--) {
			const q = askQueue[i];
			if (q.runId === ask.runId && parsePermission(q)) {
				askQueue.splice(i, 1);
				void invoke("answer_question", { runId: q.runId, questionId: q.id, answers: ["Allow once"] }).catch(() => {});
			}
		}
	}
	// The run-wide allow is ours, not the CLI's: answer "Allow once" and remember.
	const runAllow = payload.answers?.find((a) => a.startsWith(RUN_ALLOW_PREFIX));
	if (runAllow) {
		const tool = runAllow.slice(RUN_ALLOW_PREFIX.length);
		if (!runToolAllow.has(ask.runId)) runToolAllow.set(ask.runId, new Set());
		runToolAllow.get(ask.runId).add(tool);
		payload = { ...payload, answers: ["Allow once"] };
		// Questions already queued for this tool in this run go through too.
		for (let i = askQueue.length - 1; i >= 0; i--) {
			const q = askQueue[i];
			if (q.runId === ask.runId && parsePermission(q)?.tool === tool) {
				askQueue.splice(i, 1);
				void invoke("answer_question", { runId: q.runId, questionId: q.id, answers: ["Allow once"] }).catch(() => {});
			}
		}
	}
	try {
		await invoke("answer_question", {
			runId: ask.runId,
			questionId: ask.id,
			...payload,
		});
	} catch (error) {
		pushStatus(
			`Could not answer the agent: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
	const next = askQueue.shift();
	if (next) showAsk(next);
}

/** A run ended: its unanswered questions are void. */
function dropAsksForRun(runId) {
	runToolAllow.delete(runId);
	bypassRuns.delete(runId);
	for (let i = askQueue.length - 1; i >= 0; i--) {
		if (askQueue[i].runId === runId) askQueue.splice(i, 1);
	}
	if (askState && askState.runId === runId) {
		askState = null;
		const next = askQueue.shift();
		if (next) showAsk(next);
		else renderAsk();
	}
}

askCard.addEventListener("keydown", (event) => {
	if (!askState) return;
	const action = keyAction(askState, event.key);
	if (!action || (settingsDialog.open && action !== "settings")) return;
	event.preventDefault();
	event.stopPropagation();
	if (action.dismiss) void sendAsk({ dismissed: true });
	else if (action.submit) void sendAsk({ answers: action.submit });
	else if (action.next) {
		askState = action.next;
		renderAsk();
	}
});
askSubmit.addEventListener("click", () => {
	if (askState) void sendAsk({ answers: withOwnAnswer(askState, askState.ownText) });
});
askDismiss.addEventListener("click", () => void sendAsk({ dismissed: true }));

// ---- Host requests (CLI asks the .app for something only it can do) --------

const HOST_REQUEST_HANDLERS = {
	cua_permissions: (payload) => invoke("cua_permissions", { request: payload?.request === true }),
	cua_screenshot: (payload) =>
		invoke("cua_screenshot", { maxEdge: Number.isInteger(payload?.maxEdge) ? payload.maxEdge : null }),
	cua_frontmost: () => invoke("cua_frontmost"),
	cua_input: (payload) =>
		invoke("cua_input", { expectedBundle: String(payload?.expectedBundle ?? ""), action: payload?.action ?? {} }),
};

async function serveHostRequest(event, runId) {
	if (runId == null || typeof event.id !== "string") return;
	const handler = HOST_REQUEST_HANDLERS[event.kind];
	let reply;
	try {
		if (!handler) throw new Error(`unknown host request: ${String(event.kind)}`);
		reply = { result: await handler(event.payload ?? {}) };
	} catch (error) {
		reply = { error: error instanceof Error ? error.message : String(error) };
	}
	try {
		await invoke("host_reply", { runId, requestId: event.id, ...reply });
	} catch (error) {
		pushStatus(
			`Could not reply to the agent: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
}

// ---- Conversation -----------------------------------------------------------

function handleStreamedEvent(event, meta) {
	// Streamed events always belong to the thread that owns the run. The
	// runner passes the run's correlation id as `meta.runId`; routing uses it
	// (see below). If the user switched tabs mid-run, the owner slot still
	// advances and renders when it becomes active again — the DOM never shows
	// another tab's data.
	const runId = meta?.runId ?? null;
	if (event.type === "host_request") {
		void serveHostRequest(event, runId);
		return;
	}
	if (event.type === "tool_result" || event.type === "tool_call") reactToTool(runId, event);
	if (event.type === "ask_user") {
		const ask = askFromEvent(event, runId);
		if (ask) showAsk(ask);
		return;
	}
	if (event.type === "result") dropAsksForRun(runId);
	// Already applied from the run result (the event lost the race): skip.
	if (event.type === "steered" && runId != null) {
		const seen = steeredFor(runId);
		const at = seen.fromResult.indexOf(event.content);
		if (at !== -1) {
			seen.fromResult.splice(at, 1);
			return;
		}
	}
	// Route strictly by the run's correlation id (the runner passes it as the
	// second onEvent argument); the event body is never trusted for routing.
	// Events without an id fall back to the active thread (harness fixtures).
	const owner =
		(runId != null && threads.tabs.find((t) => t.id === runOwners.get(runId))) ??
		threads.tabs.find((t) => t.id === activeThreadId);
	if (!owner) return;
	const ownerId = owner.id;
	const ownerIsActive = ownerId === activeThreadId;

	// Display-only live pings: never touch the run state or re-render.
	if (event.type === "tool_progress" || event.type === "tool_output" || event.type === "status") {
		noteLiveActivity(ownerId, event);
		if (ownerIsActive) paintLiveActivity();
		return;
	}
	clearLiveActivity(ownerId, event);
	if ((event.type === "text" || event.type === "tool_call") && settingsChrome.firstReplyClock.has(ownerId)) {
		const clock = settingsChrome.firstReplyClock.get(ownerId);
		settingsChrome.firstReplyClock.delete(ownerId);
		settingsChrome.noteFirstReply(clock.model, Date.now() - clock.at);
	}
	if (event.type === "result" || event.type === "error") settingsChrome.firstReplyClock.delete(ownerId);
	if (event.type === "tool_call" && event.id) toolStartedAt.set(event.id, Date.now());
	if (event.type === "tool_result" && event.id) {
		toolStartedAt.delete(event.id);
		backgroundRequested.delete(event.id);
	}

	const nextState = reduceRunEvent(owner.state, event);
	const patch = {
		state: nextState,
		streamed: owner.streamed || event.type === "text" || event.type === "error",
	};
	// The live run absorbed a message typed mid-run: it leaves the queue (so it
	// never fires again as a new run) and the reducer placed it in the chat.
	if (event.type === "steered" && event.content) {
		patch.queue = queueOf(removeQueuedPrompt(threads, ownerId, event.content), ownerId);
		if (runId != null) steeredFor(runId).fromEvents.push(event.content);
	}
	// Assistant prose may share links; they land in this thread's gallery.
	if (event.type === "text") {
		const links = extractLinks(event.content);
		if (links.length) {
			const nextLinks = addLinks(owner.artifactLinks, links);
			if (nextLinks !== owner.artifactLinks) {
				patch.artifactLinks = nextLinks;
			}
		}
	}
	// Image tools emit the persisted `saved: <path>` line as a tool_result,
	// not assistant text. Accept both event types so generated images enter
	// the same Gallery used for files touched by tools.
	if (event.type === "text" || event.type === "tool_result") {
		const savedImages = extractSavedImagePaths(event.content);
		if (savedImages.length) {
			let nextArtifacts = owner.artifacts;
			for (const imagePath of savedImages) nextArtifacts = addArtifact(nextArtifacts, imagePath);
			if (nextArtifacts !== owner.artifacts) patch.artifacts = nextArtifacts;
		}
	}
	// tool_call fires before the tool runs: snapshot the current file content
	// as the diff's "before" side, and add it to this thread's artifacts.
	if (event.type === "tool_call") {
		const path = extractToolFilePath(event.name, event.input);
		if (path && event.id) previewCandidates.set(event.id, path);
		if (path) {
			const next = addArtifact(owner.artifacts, path);
			if (next !== owner.artifacts) patch.artifacts = next;
			void captureBeforeFor(ownerId, path);
		}
		if (isEditTool(event.name) && event.id) void captureEditSnapshot(ownerId, event.id, event.input);
	}
	threads = updateThread(threads, ownerId, patch);

	// The DOM belongs to the active tab; a background run skips rendering.
	if (!ownerIsActive) return;

	const fresh = threads.tabs.find((t) => t.id === ownerId);
	if (fresh) {
		state = fresh.state;
		artifacts = fresh.artifacts;
		artifactLinks = fresh.artifactLinks;
		streamedThisRun = fresh.streamed;
	}
	// A text delta is one token: coalesce its paint with the rest of the frame.
	// Every other event (tool call/result, steer, result, error) is a state
	// boundary that must land immediately, so it flushes the queue first.
	if (event.type === "text") {
		requestPaint({
			conversation: true,
			artifacts: Boolean(patch.artifacts || patch.artifactLinks),
			timeline: true,
		});
	} else {
		flushPaint();
		if (event.type !== "tool_result") renderTimeline();
		if (event.type === "error") {
			renderConversation({ keepPosition: true });
			renderArtifacts();
		}
	}
	if (event.type === "steered") {
		renderConversation({ keepPosition: true });
		renderQueueChip();
	}
	if (event.type === "tool_call" && (event.name === "ScheduleTask" || event.name === "CronCreate" || event.name === "CronDelete" || event.name === "CronList")) scheduleCalls.add(event.id);
	if (event.type === "tool_result" && scheduleCalls.delete(event.id) && !event.is_error) {
		const confirmation = String(event.content ?? "").match(/^Scheduled [^.]*\./);
		if (confirmation) showToast(`\u2713 ${confirmation[0]}`);
		void loadScheduled();
	}
	if (event.type === "tool_call" || event.type === "tool_result") {
		renderLedger();
		refreshRunChain();
	}
	if (event.type === "tool_result" && !event.is_error && previewCandidates.has(event.id)) {
		const target = previewCandidates.get(event.id);
		previewCandidates.delete(event.id);
		if (/^(Write|Edit|MultiEdit)$/.test(event.name ?? "")) void previewAgentFile(target);
	}
	if (patch.artifacts && (event.type === "tool_call" || event.type === "tool_result")) {
		renderArtifacts(); // a new artifact card landed
	}
	if (event.type === "tool_result" && isEditTool(event.name)) {
		renderSessionDiff(); // an edit landed: refresh "+N -M lines"
	}
	if (event.type === "result") {
		// real context usage landed; refresh the status-bar meter
		renderStatusBar();
	}
}

async function run(queuedPrompt, queuedThreadId) {
	await composerMedia.awaitAttachmentQueue();
	const prompt = queuedPrompt ?? composerMedia.buildComposerPrompt();
	if (!prompt.trim()) return;
	// A run holds the floor: close the mic. The reply reopens it when spoken.
	if (composerMedia.isVoiceActive()) composerMedia.stopVoiceListening();
	// "@Scout …" invites that bot into this chat, then sends the rest.
	const mention = queuedPrompt === undefined && prompt.match(/^@([A-Za-z0-9_-]{1,40})\s+([\s\S]+)$/);
	if (mention) {
		const byName = () => botsUi.getBotCache().find((b) => b.name.toLowerCase() === mention[1].toLowerCase());
		let named = byName();
		// A bot made outside the app (the CLI) is not cached yet: look once more.
		if (!named) {
			try {
				botsUi.setBotCache(await invoke("list_bots"));
			} catch {}
			named = byName();
		}
		if (named && activeThreadId != null) {
			if (threadBots.get(activeThreadId)?.name !== named.name) window.__nakataAttachBot?.(named);
			input.value = mention[2].trim();
			resizeInput();
			return run();
		}
	}
	// "/teach <rule>" (or "/öğret") in a bot chat teaches the bot directly.
	const teach = queuedPrompt === undefined && prompt.match(/^\/(teach|öğret|ogret)\s+([\s\S]+)$/i);
	if (teach && threadBots.get(activeThreadId)) {
		input.value = "";
		resizeInput();
		void teachBot(activeThreadId, teach[2].trim(), "teach");
		if (composerMedia.isVoiceActive()) composerMedia.listenVoice();
		return;
	}
	const targetThreadId = queuedThreadId ?? activeThreadId;
	// A correction typed to a bot ("hayır…", "yanlış…", "no, …") is implicit
	// 👎 feedback: the bot reflects on its last answer in the background.
	if (queuedPrompt === undefined) maybeLearnFromCorrection(targetThreadId, prompt);
	if (
		runnerOf(targetThreadId).isRunning ||
		threads.tabs.find((t) => t.id === targetThreadId)?.state.status ===
			"running"
	) {
		// A run is already active in this thread: the prompt waits in that
		// thread's queue and fires automatically when the run finishes. Other
		// threads stay free to run in parallel.
		if (queuedPrompt === undefined) composerMedia.clearAttachments();
		queuePrompt(prompt, targetThreadId);
		return;
	}
	const runThreadId = targetThreadId;
	const ownerIsActive = runThreadId === activeThreadId;
	const mode = permissionMode.value;
	const requestId = nextRequestId();
	runOwners.set(requestId, runThreadId);
	userStopped.delete(runThreadId);
	runningThreads.add(runThreadId);
	renderThreadTabs();
	if (document.documentElement.classList.contains("ui-signature")) renderSessions();
	const attachmentCount = composerMedia.getAttachmentsCount();
	// The composer belongs to the active tab; a queued prompt auto-firing for
	// a background thread must not clear or re-render it.
	if (ownerIsActive) {
		composerMedia.clearAttachments();
		streamedThisRun = false;
	}
	// The submitted event lands on the run owner's slot — the active globals
	// may belong to a different tab when a queued prompt fires.
	const ownerTab = threads.tabs.find((t) => t.id === runThreadId);
	const ownerState = ownerTab?.state ?? state;
	botMood(runThreadId, "thinking");
	const submittedState = reduceRunEvent(ownerState, {
		type: "submitted",
		prompt,
		permissionMode: permissionMode.value,
	});
	const prevTitle = ownerTab?.title || UNTITLED;
	const nextTitle =
		prevTitle === UNTITLED
			? readableTitle(prompt).slice(0, 42)
			: prevTitle;
	threads = updateThread(threads, runThreadId, {
		state: submittedState,
		title: nextTitle,
	});
	// Background threads also enter "running" here: the tab strip must show
	// their dot even when the composer belongs to a different tab.
	renderThreadTabs();
	if (ownerIsActive) {
		state = submittedState;
		if (attachmentCount > 0)
			pushStatus(
				`Sent with ${attachmentCount} attachment${attachmentCount > 1 ? "s" : ""}`,
				"ok",
			);
		if (rawTitle() === UNTITLED) setTitle(nextTitle);
		if (document.documentElement.classList.contains("ui-signature")) renderSessions();
		renderConversation();
		input.value = "";
		resizeInput();
		syncComposerAction();
		metaMode.textContent = i18n(modeLabels[mode]);
		setRunState(
			"Working",
			"Nakata is running in the selected workspace.",
			"running",
		);
	}
	try {
		// A bot-bound thread runs as that bot: its model, its instructions (an
		// extra system prompt) and its tool allowlist. No bot = plain run.
		pinThreadCwd(runThreadId);
		const bot = threadBots.get(runThreadId);
		const runModel = takeModelOverride(runThreadId) || (bot?.model && bot.model.trim()) || modelPicker.value;
		settingsChrome.firstReplyClock.set(runThreadId, { model: runModel, at: Date.now() });
		const agentPersona = [NAKATA_WORKBENCH_PERSONA, bot?.persona].filter(Boolean).join("\n\n");
		const result = await runnerOf(runThreadId).run({
			prompt,
			cwd: agentCwdFor(runThreadId),
			requestId,
			permissionMode: mode,
			model: runModel,
			effort: prefs.get("effort", "") || undefined,
			agentPersona,
			agentTools: bot?.tools || undefined,
			onEvent: handleStreamedEvent,
		});
		reconcileSteered(runThreadId, requestId, result.steered);
		// Whatever the last frame queued is already the final text: land it
		// before the completion rebuild so no token is dropped from the DOM.
		flushPaint();
		const owner = threads.tabs.find((t) => t.id === runThreadId);
		const streamed = owner?.streamed ?? streamedThisRun;
		// The CLI reports a provider error on the stream (an error message) and/or
		// in the result; remember which provider just failed for "Retry with".
		const streamedError = [...(owner?.state.messages ?? [])].reverse().find((m) => m.role === "error")?.text;
		noteModelOutcome(runModel, result.isError ? [result.error, result.result, streamedError].filter(Boolean).join("\n") : null);
		// The streamed prose is already the conversation; only append the
		// terminal result when nothing streamed (pure tool runs, verification
		// summaries, error text that never hit the stream). Applied to the run
		// owner's slot, not the (possibly switched-away) active globals.
		let finalState;
		if (!streamed) {
			finalState = reduceRunEvent(owner.state, {
				type: result.isError ? "error" : "completed",
				error: result.isError && userStopped.has(runThreadId) ? STOPPED_BY_USER : result.result,
				result: result.result,
				sessionId: result.sessionId,
				isError: result.isError,
			});
		} else {
			finalState = {
				...owner.state,
				status: result.isError ? "error" : "completed",
				isError: Boolean(result.isError),
				sessionId: result.sessionId ?? owner.state.sessionId,
			};
		}
		threads = updateThread(threads, runThreadId, {
			state: finalState,
			sessionId: result.sessionId ?? finalState.sessionId,
		});
		rememberBotForThread(runThreadId);
		botMood(runThreadId, result.isError ? "sad" : "happy");
		const ownerIsActive = runThreadId === activeThreadId;
		// Run finished: read the post-run content of every touched file so the
		// review diffs can render accept/reject cards.
		await captureAfterFor(runThreadId);
		if (ownerIsActive) {
			state = finalState;
			streamedThisRun = streamed;
			renderConversation({ keepPosition: true });
			renderLedger();
			renderTimeline();
			renderStatusBar();
			const shortSession = (result.sessionId ?? finalState.sessionId)
				? (result.sessionId ?? finalState.sessionId).slice(0, 8)
				: "New";
			sessionLabel.textContent = result.sessionId
				? `SESSION ${shortSession}`
				: "NEW SESSION";
			metaSession.textContent = shortSession;
			setRunState(
				result.isError ? "Stopped" : "Verified exit",
				result.isError
					? "The run stopped with an error; nothing is being claimed as done."
					: "The Nakata process completed successfully and returned structured output.",
				result.isError ? "fail" : "pass",
			);
			if (composerMedia.isVoiceActive()) {
				// Hands-free loop: speak the reply that just landed, then listen.
				const answer = [...finalState.messages].reverse().find((m) => m.role === "assistant");
				if (answer?.text) composerMedia.speakReply(answer.text);
				else composerMedia.listenVoice();
			}
		}
	} catch (error) {
		flushPaint();
		botMood(runThreadId, "sad");
		const owner = threads.tabs.find((t) => t.id === runThreadId);
		const stoppedByUser = userStopped.has(runThreadId);
		const finalState = reduceRunEvent(owner.state, {
			type: "error",
			error: stoppedByUser ? STOPPED_BY_USER : error instanceof Error ? error.message : String(error),
		});
		threads = updateThread(threads, runThreadId, { state: finalState });
		await captureAfterFor(runThreadId);
		if (runThreadId === activeThreadId) {
			state = finalState;
			renderConversation({ keepPosition: true });
			renderLedger();
			renderTimeline();
			setRunState(
				"Stopped",
				stoppedByUser ? "You stopped this run." : "The Nakata process failed or returned invalid output.",
				"fail",
			);
			if (composerMedia.isVoiceActive()) composerMedia.listenVoice();
		}
	} finally {
		userStopped.delete(runThreadId);
		runOwners.delete(requestId);
		// Outlive the runner's 2s event grace so a late `steered` is still matched.
		setTimeout(() => steeredSeen.delete(requestId), 5000);
		runningThreads.delete(runThreadId);
		// A run (or a /login) just finished: the session may have changed.
		void refreshAuth(/^\s*\/(login|logout)\b/.test(prompt));
		renderThreadTabs();
		void loadSessions();
		if (runThreadId === activeThreadId) {
			syncComposerAction();
			input.focus();
		}
		// A background run finished while the voice loop waited: reopen the mic
		// in whatever tab is active now. A spoken reply has its own phase.
		if (composerMedia.isVoiceActive() && composerMedia.getVoicePhase() === "thinking") composerMedia.listenVoice();
		// The run finished: fire the next prompt queued for THIS thread (the
		// queue is per-thread, so a background run drains into its own tab).
		const next = dequeuePrompt(threads, runThreadId);
		threads = next.threads;
		renderQueueChip();
		if (next.prompt) void run(next.prompt, runThreadId);
	}
}

// ---- Composer queue (M10) ----------------------------------------------------

/**
 * Queue a prompt for a thread (default: the active one) and surface the
 * chip. The prompt fires automatically once that thread's run finishes.
 */
function queuePrompt(prompt, threadId = activeThreadId) {
	if (!prompt.trim()) return;
	threads = enqueuePrompt(threads, threadId, prompt);
	renderQueueChip();
	// Hand the message to the live run too. The CLI folds it in at its next
	// safe point (a `steered` event then moves it from the queue into the
	// chat); if the run cannot take it, it simply stays queued for the next run.
	const liveRunId = activeRunIdFor(threadId);
	if (liveRunId) {
		invoke("send_user_message", { runId: liveRunId, content: prompt }).catch(() => {
			/* stays queued: fires as the next run when this one finishes */
		});
	}
	if (document.documentElement.classList.contains("minimal")) {
		if (threadId === activeThreadId) {
			renderConversation();
			input.value = "";
			resizeInput();
		}
	} else {
		pushStatus(liveRunId ? "Sent to the running task — it joins at the next step." : "Prompt queued behind the running task.", "info");
	}
}

/** The correlation id of the run currently owned by a thread, if any. */
function activeRunIdFor(threadId) {
	for (const [requestId, owner] of runOwners) {
		if (owner === threadId) return requestId;
	}
	return null;
}

/**
 * The run result lists every message the CLI folded in. Tauri delivers events
 * and the command result on separate channels, so a `steered` event may not
 * have been handled yet; apply the ones still missing here, before the queue
 * drains, so an absorbed message is never re-sent as a new run.
 */
function reconcileSteered(threadId, requestId, steered) {
	if (!Array.isArray(steered) || steered.length === 0) return;
	const seen = steeredFor(requestId);
	for (const content of steered) {
		const at = seen.fromEvents.indexOf(content);
		if (at !== -1) {
			seen.fromEvents.splice(at, 1);
			continue;
		}
		const owner = threads.tabs.find((t) => t.id === threadId);
		if (!owner) return;
		seen.fromResult.push(content);
		threads = removeQueuedPrompt(threads, threadId, content);
		threads = updateThread(threads, threadId, {
			state: reduceRunEvent(owner.state, { type: "steered", content }),
		});
	}
	renderQueueChip();
}

/** Reflect the active thread's queue length in the composer chip. */
function renderQueueChip() {
	if (!queueChip) return;
	const queued = queueOf(threads, activeThreadId);
	const count = queued.length;
	queueChip.hidden = count === 0;
	if (queueCount) queueCount.textContent = String(count);
	// Say what will actually happen: a live run takes the message in at its
	// next step (it was already handed to its stdin); otherwise it waits.
	const label = queueChip.querySelector(".queue-chip-label");
	if (label && count) {
		const first = String(queued[0] ?? "").replace(/\s+/g, " ").trim();
		const preview = first.length > 48 ? `${first.slice(0, 47)}…` : first;
		const live = Boolean(activeRunIdFor(activeThreadId));
		const what = live ? "joins the running task at its next step" : "runs when the current task finishes";
		label.textContent = count === 1 ? `“${preview}” · ${what}` : `queued · ${what}`;
		queueChip.title = queued.map((q, n) => `${n + 1}. ${q}`).join("\n");
	}
}

/** Wire the chip's clear button (drops the active thread's queue). */
function setupQueueClear() {
	if (!queueClear) return;
	queueClear.addEventListener("click", () => {
		threads = clearQueue(threads, activeThreadId);
		renderQueueChip();
		pushStatus("Queued prompts cleared.", "info");
	});
}

// ---- Thread tabs (M9) -------------------------------------------------------

/** Write the active tab's globals back into its slot. */
function syncActiveSlot() {
	if (!activeThreadId) return;
	threads = updateThread(threads, activeThreadId, {
		title: rawTitle(),
		state,
		artifacts,
		artifactLinks,
		review,
	});
}

/** Persist the active tab (runner session id included) before switching. */
function saveActiveThread() {
	if (!activeThreadId) return;
	syncActiveSlot();
	threads = updateThread(threads, activeThreadId, {
		sessionId: runnerOf(activeThreadId).sessionId,
	});
}

/** Swap the globals to the active tab's slot and re-render thread-owned UI. */
function loadActiveThread() {
	const tab = threads.tabs.find((t) => t.id === activeThreadId);
	if (!tab) return;
	state = tab.state;
	artifacts = tab.artifacts;
	artifactLinks = tab.artifactLinks;
	review = tab.review;
	// Pin this tab's own runner to the thread's session so the next run
	// continues the right conversation.
	if (tab.sessionId) runnerOf(activeThreadId).resume(tab.sessionId);
	else runnerOf(activeThreadId).reset();
	streamedThisRun = tab.streamed ?? false;
	artifactQuery = "";
	if (artifactSearch) artifactSearch.value = "";
	composerMedia.clearAttachments();
	input.value = "";
	resizeInput();
	setTitle(tab.title || UNTITLED);
	sessionLabel.textContent = tab.sessionId
		? `SESSION ${tab.sessionId.slice(0, 8)}`
		: "NEW SESSION";
	metaSession.textContent = tab.sessionId ? tab.sessionId.slice(0, 8) : "New";
	syncComposerAction();
	renderThreadTabs();
	renderQueueChip();
	renderConversation();
	renderLedger();
	renderTimeline();
	renderArtifacts();
	renderStatusBar();
	if (document.documentElement.classList.contains("ui-signature")) renderSessions();
}

function switchThread(id) {
	if (id === activeThreadId) return;
	saveActiveThread();
	threads = activateThread(threads, id);
	activeThreadId = id;
	loadActiveThread();
}

/** Open a fresh conversation tab (blocked while a run is active). */
function newThread(options = {}) {
	saveActiveThread();
	const { threads: next, id } = nextThreadId(threads);
	threads = addThread(next, {
		id,
		title: UNTITLED,
		sessionId: null,
		state: createRunState(),
		artifacts: [],
		artifactLinks: [],
		review: createReviewState(),
		streamed: false,
	});
	activeThreadId = id;
	loadActiveThread();
	renderThreadTabs();
	input.focus();
	schedulePrewarm();
	if (options.worktree) void bindWorktreeToThread(id, options.worktree);
}

/**
 * Create an isolated worktree checkout and pin the thread to it. On failure
 * the thread stays on the workspace root with a visible status line — never
 * a silent fallback that pretends isolation happened.
 */
async function bindWorktreeToThread(threadId, title) {
	try {
		const created = await invoke("git_worktree_create", {
			cwd: workspaceCwd(),
			threadId,
			title: title || null,
		});
		threads = updateThread(threads, threadId, {
			worktreePath: created.path,
			worktreeBranch: created.branch,
		});
		if (threadId === activeThreadId) {
			setTitle(threads.tabs.find((t) => t.id === threadId)?.title || UNTITLED);
		}
		renderThreadTabs();
		pushStatus(`Isolated worktree ready: ${created.branch}`, "ok");
	} catch (error) {
		pushStatus(
			`Worktree isolation failed, thread stays on the main checkout: ${
				error instanceof Error ? error.message : String(error)
			}`,
			"warn",
		);
	}
}

/**
 * Remove a closed tab's managed worktree. A dirty or unmerged checkout is
 * never deleted silently: the dialog defaults to keeping it, and only an
 * explicit confirmation deletes it together with its changes.
 */
async function releaseThreadWorktree(tab) {
	if (!tab?.worktreePath) return true;
	try {
		await invoke("git_worktree_remove", {
			cwd: workspaceCwd(),
			path: tab.worktreePath,
			force: false,
		});
		return true;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const discard = await appConfirm(
			`Worktree "${tab.worktreeBranch || tab.worktreePath}" cannot be removed cleanly (${reason}). Delete it WITH its changes?`,
			{ okLabel: "Delete", danger: true },
		);
		if (!discard) {
			pushStatus(`Worktree kept for later: ${tab.worktreeBranch || tab.worktreePath}`, "warn");
			return false;
		}
		try {
			await invoke("git_worktree_remove", {
				cwd: workspaceCwd(),
				path: tab.worktreePath,
				force: true,
			});
			pushStatus(`Worktree deleted with its changes: ${tab.worktreeBranch}`, "warn");
			return true;
		} catch (forceError) {
			pushStatus(
				`Could not delete worktree: ${
					forceError instanceof Error ? forceError.message : String(forceError)
				}`,
				"warn",
			);
			return false;
		}
	}
}

/** Close a tab (never the running one); closing the last reopens a fresh one. */
async function closeThreadTab(id) {
	if (runningThreads.has(id)) {
		pushStatus("Cannot close a thread while its run is active.", "warn");
		return;
	}
	const tab = threads.tabs.find((t) => t.id === id);
	if (tab && (tab.state.messages.length > 0 || tab.title !== UNTITLED)) {
		const proceed = await appConfirm(
			`Close thread "${tab.title || UNTITLED}"?`,
			{ okLabel: "Close" },
		);
		if (!proceed) return;
	}
	if (!(await releaseThreadWorktree(tab))) return;
	saveActiveThread();
	for (const key of editSnapshots.keys()) {
		if (key.startsWith(`${id}:`)) editSnapshots.delete(key);
	}
	liveToolFrom.delete(id);
	threads = removeThread(threads, id);
	activeThreadId = threads.activeId;
	if (threads.tabs.length === 0) {
		const { threads: next, id: fresh } = nextThreadId(threads);
		threads = addThread(next, {
			id: fresh,
			title: UNTITLED,
			sessionId: null,
			state: createRunState(),
			artifacts: [],
			artifactLinks: [],
			review: createReviewState(),
			streamed: false,
		});
		activeThreadId = fresh;
	}
	loadActiveThread();
}

/** Render the thread tab strip (titles, running dot, close, new). */
function renderThreadTabs() {
	if (typeof updateBotChip === "function") updateBotChip();
	if (!threadTabs) return;
	threadTabs.replaceChildren();
	for (const tab of threads.tabs) {
		const active = tab.id === activeThreadId;
		const tabEl = document.createElement("div");
		tabEl.className = `thread-tab${active ? " active" : ""}`;
		tabEl.setAttribute("role", "tab");
		tabEl.setAttribute("aria-selected", String(active));
		tabEl.title = tab.title || UNTITLED;
		tabEl.addEventListener("click", () => switchThread(tab.id));
		const name = document.createElement("span");
		name.className = "thread-tab-name";
		name.textContent = tab.title || UNTITLED;
		tabEl.append(name);
		if (tab.worktreePath) {
			const wt = document.createElement("span");
			wt.className = "thread-tab-wt";
			wt.textContent = "⎇";
			wt.title = `${tab.worktreeBranch ?? "worktree"}\n${tab.worktreePath}`;
			tabEl.append(wt);
		}
		if (tab.state.status === "running" || runnerById(tab.id)?.isRunning) {
			const dot = document.createElement("span");
			dot.className = "thread-tab-dot";
			dot.textContent = "●";
			tabEl.append(dot);
		}
		const close = document.createElement("button");
		close.type = "button";
		close.className = "thread-tab-close";
		close.setAttribute("aria-label", `Close ${tab.title || UNTITLED}`);
		close.textContent = "×";
		close.addEventListener("click", (event) => {
			event.stopPropagation();
			closeThreadTab(tab.id);
		});
		tabEl.append(close);
		threadTabs.append(tabEl);
	}
	const add = document.createElement("button");
	add.type = "button";
	add.className = "thread-tab-add";
	add.setAttribute("aria-label", "New thread tab");
	add.textContent = "+";
	add.addEventListener("click", () => newThread());
	threadTabs.append(add);
}

// ---- Workspace chrome: nav views ----------------------------------------------

const settingsDialog = document.querySelector("#settings-view");
const settingsPageButtons = settingsDialog.querySelectorAll("[data-settings-page]");

function showView(name) {
	if (name === "settings") {
		if (settingsDialog.open) {
			settingsDialog.close(); // Cmd+, or Customize toggles the modal.
			return;
		}
		settingsDialog.showModal();
		settingsPageButtons[0].click();
		settingsDialog.querySelector(".settings-body").scrollTop = 0;
		return;
	}
	if (settingsDialog.open) settingsDialog.close();
	for (const button of navButtons) {
		button.classList.toggle("active", button.dataset.view === name);
	}
	for (const [key, view] of Object.entries(panelViews)) {
		view.hidden = key !== name;
	}
}

// Gallery search filters files, images and links live as the user types.
function setupArtifactSearch() {
	if (!artifactSearch) return;
	artifactSearch.addEventListener("input", () => {
		artifactQuery = artifactSearch.value;
		renderArtifacts();
	});
}

// ---- Command palette --------------------------------------------------------

function buildPalette() {
	const modelCommands = settingsChrome ? settingsChrome.buildModelPaletteCommands() : [];
	palette = createPalette([
		{ id: "new-session", title: "New session", hint: "open a fresh thread tab", run: newThread },
		...(appSandboxed
			? []
			: [{ id: "identify-song", title: "Identify song", hint: "listen through the mic and name what's playing", run: () => composerMedia.identifySong() }]),
		{ id: "toggle-left", title: "Toggle sidebar", hint: "show or hide the left panel", run: () => void toggleLeftPanel() },
		{ id: "toggle-right", title: "Toggle files rail", hint: "show or hide the right panel", run: () => void toggleRightRail() },
		...(appSandboxed
			? []
			: [{ id: "open-terminal", title: "Open terminal", hint: "shell in the bottom pane", run: () => showRailTab("terminal") }]),
		{ id: "open-git", title: "Open git review", hint: "working-tree changes and commit", run: () => showRailTab("git") },
		{ id: "open-artifacts", title: "Open artifacts", hint: "files the agent touched this session", run: () => showView("artifacts") },
		{ id: "open-settings", title: "Open settings", hint: "workspace, model, engine", run: () => showView("settings") },
		{ id: "refresh-tree", title: "Refresh file tree", hint: "reload the workspace explorer", run: () => void loadRoot() },
		{ id: "mode-chat", title: "Switch mode: Chat", hint: "talk and search the web, no files or commands", run: () => setMode("chat", true) },
		{ id: "mode-edit", title: "Switch mode: Edit", hint: "accept edits automatically", run: () => setMode("acceptEdits", true) },
		{ id: "mode-review", title: "Switch mode: Review", hint: "ask before each edit", run: () => setMode("default", true) },
		{ id: "mode-plan", title: "Switch mode: Plan", hint: "read-only planning", run: () => setMode("plan", true) },
		...modelCommands,
	]);
}

const scheduleCalls = new Set();
const toast = document.createElement("div");
toast.className = "toast";
toast.hidden = true;
toast.setAttribute("role", "status");
document.body.append(toast);
let toastTimer = null;

function showToast(text, signatureOnly = false) {
	toast.textContent = text;
	toast.dataset.signatureNotice = String(signatureOnly);
	toast.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		toast.hidden = true;
	}, document.documentElement.classList.contains("ui-signature") ? 4000 : 6000);
}

const scheduledBox = document.querySelector("#scheduled-box");
const scheduledList = document.querySelector("#scheduled-list");

async function loadScheduled() {
	try {
		// Persistent CronCreate jobs come from the Rust side (launchd/crontab); an
		// older sidecar without the command just yields an empty list.
		const [tasks, cronJobs] = await Promise.all([
			invoke("scheduled_tasks"),
			invoke("cron_jobs").catch(() => []),
		]);
		scheduledList.replaceChildren();
		scheduledBox.hidden = tasks.length === 0 && cronJobs.length === 0;
		for (const task of tasks) {
			const row = document.createElement("div");
			row.className = "scheduled-row";
			const text = document.createElement("div");
			text.className = "scheduled-text";
			const title = document.createElement("strong");
			title.textContent = task.name.replace(/^task-/, "");
			const when = document.createElement("span");
			when.textContent = ` · ${formatSchedule(task)}`;
			const detail = document.createElement("div");
			detail.className = "scheduled-detail";
			// What the last run concluded (its final section), else the task.
			detail.textContent = task.last ? lastRunSummary(task.last.text) || task.task : task.task;
			detail.title = task.last?.text ?? task.task ?? "";
			const state = scheduleState(task);
			row.classList.add(`scheduled-${state}`);
			text.append(title, when, detail);
			const cancel = document.createElement("button");
			cancel.type = "button";
			cancel.className = "scheduled-cancel";
			// A one-off that ran (or was missed) is history: remove, not cancel.
			cancel.textContent = i18n(scheduleAction(task));
			cancel.addEventListener("click", async () => {
				await invoke("scheduled_task_cancel", { name: task.name });
				void loadScheduled();
			});
			row.append(text, cancel);
			scheduledList.append(row);
		}
		for (const job of cronJobs) {
			const row = document.createElement("div");
			row.className = "scheduled-row scheduled-cron scheduled-recurring";
			const text = document.createElement("div");
			text.className = "scheduled-text";
			const title = document.createElement("strong");
			title.textContent = job.label;
			const when = document.createElement("span");
			when.textContent = ` · ${formatCronJob(job)}`;
			const detail = document.createElement("div");
			detail.className = "scheduled-detail";
			detail.textContent = cronPromptPreview(job);
			detail.title = job.prompt ?? "";
			text.append(title, when, detail);
			const remove = document.createElement("button");
			remove.type = "button";
			remove.className = "scheduled-cancel";
			remove.textContent = i18n("Remove");
			remove.addEventListener("click", async () => {
				await invoke("cron_job_delete", { label: job.label });
				void loadScheduled();
			});
			row.append(text, remove);
			scheduledList.append(row);
		}
	} catch {
		scheduledBox.hidden = true;
	}
}

const appSwitch = document.querySelector("#app-switch");

function syncAppSwitch() {
	const value = permissionMode.value;
	document.body.dataset.mode = value;
	if (value !== "chat") prefs.set("codeMode", value);
	else void loadScheduled();
	for (const button of appSwitch.querySelectorAll("button")) {
		button.classList.toggle("active", (button.dataset.app === "chat") === (value === "chat"));
	}
}

appSwitch.addEventListener("click", (event) => {
	const app = event.target.closest("button")?.dataset.app;
	if (!app || (app === "chat") === (permissionMode.value === "chat")) return;
	setMode(app === "chat" ? "chat" : prefs.get("codeMode", "acceptEdits"), true);
});

function setMode(value, announce = false) {
	permissionMode.value = value;
	prefs.set("mode", value);
	metaMode.textContent = i18n(modeLabels[value]);
	document.querySelector("#sb-mode").textContent = i18n(modeLabels[value]);
	syncAppSwitch();
	updateSignatureAccess();
	schedulePrewarm();
	if (announce && document.documentElement.classList.contains("ui-signature")) showToast(i18n("Access mode: {mode}", { mode: i18n(modeLabels[value]) }), true);
	const tab = threads?.tabs.find((t) => t.id === activeThreadId);
	if (tab?.scope && tab.scope !== currentScope() && tab.state?.messages?.length && !runnerOf(activeThreadId).isRunning) newThread();
}

function renderPaletteResults() {
	const matches = filterPalette(palette, paletteInput.value);
	palette.active = Math.min(palette.active, Math.max(0, matches.length - 1));
	paletteResults.replaceChildren();
	if (matches.length === 0) {
		const empty = document.createElement("div");
		empty.className = "palette-empty";
		empty.textContent = "No matching commands";
		paletteResults.append(empty);
		return;
	}
	matches.forEach((command, index) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = `palette-command${index === palette.active ? " active" : ""}`;
		const label = document.createElement("span");
		label.textContent = command.title;
		button.append(label);
		if (command.id === "new-session") {
			const kbd = document.createElement("kbd");
			kbd.textContent = "⌘N";
			button.append(kbd);
		}
		button.addEventListener("mousedown", (event) => {
			event.preventDefault();
			runPaletteCommand(command);
		});
		paletteResults.append(button);
	});
	paletteResults.querySelector(".palette-command.active")?.scrollIntoView({
		block: "nearest",
	});
}

function runPaletteCommand(command) {
	closePalette();
	command.run();
}

function openPalette() {
	palette.open = true;
	palette.active = 0;
	paletteInput.value = "";
	paletteBackdrop.hidden = false;
	renderPaletteResults();
	paletteInput.focus();
}

function closePalette() {
	palette.open = false;
	paletteBackdrop.hidden = true;
	input.focus();
}

function toggleLeftPanel() {
	document.body.classList.toggle("hide-left");
}

function toggleRightRail() {
	document.body.classList.toggle("hide-right");
}

// ---- Boot -------------------------------------------------------------------

railPanes = setupRailPanes({
	invoke,
	listenEvents,
	prefs,
	createAnsiTerminal,
	extractToolFilePath,
	clampLeftWidth,
	clampRailWidth,
	clampWebRailWidth,
	webRailMin: WEB_RAIL_MIN,
	clampTermHeight,
	workspaceCwd,
	getState: () => state,
	getArtifacts: () => artifacts,
	getInputEl: () => input,
	resizeInput,
	getAppSandboxed: () => appSandboxed,
});

explorerEditor = setupExplorerEditor({
	invoke,
	prefs,
	appConfirm,
	workspace,
	settingsWorkspace,
	showRailTab,
	openUrl,
	agentCwdFor,
	getActiveThreadId: () => activeThreadId,
	getThreads: () => threads,
	isActiveRunnerRunning: () => runnerOf(activeThreadId).isRunning,
	newThread,
	renderStatusBar,
	loadSessions,
});

composerMedia = setupComposerMedia({
	invoke,
	prefs,
	i18n,
	showToast,
	pushStatus,
	togglePlusMenu,
	resizeInput,
	form,
	input,
	runPrompt: run,
});

botsUi = setupBotsUi({
	invoke,
	prefs,
	i18n,
	appAlert,
	showToast,
	getOpenSessionMenu: () => openSessionMenu,
	getActiveThreadId: () => activeThreadId,
	getThreads: () => threads,
	setThreads: (next) => { threads = next; },
	updateThread,
	getStateMessages: () => state.messages,
	newThread,
	switchThread,
	currentScope,
	workspaceCwd,
	pinThreadCwd,
	runnerById,
	isActiveRunnerRunning: () => runnerOf(activeThreadId)?.isRunning,
	resumeSession,
	getRenderStatusBar: () => renderStatusBar,
	renderConversation,
	getThreadModel: threadModel,
	getSessions: () => sessionsPanel.getSessions(),
	input,
	resizeInput,
	runPrompt: run,
	modelPicker,
	getPendingOrb: () => pendingOrb,
	getReplyOrb: () => replyOrb,
	getRunOwner: (runId) => runOwners.get(runId),
	threadBots,
});

settingsChrome = setupSettingsChrome({
	invoke,
	prefs,
	i18n,
	appConfirm,
	showToast,
	pushStatus,
	syncSuggestionPills,
	markActiveProject,
	workspaceCwd,
	getState: () => state,
	getActiveThreadId: () => activeThreadId,
	runnerById,
	threadBots,
	editSnapshots,
	isEditTool,
	editDiff,
	runPrompt: run,
	getAskState: () => askState,
	renderAsk,
	updateBotChip,
	setTitle,
	rawTitle,
	updateSignatureAccess,
	renderSessions,
	renderConversation,
	renderArtifacts,
	defaultModel: DEFAULT_MODEL,
	initialModels: MODELS,
	schedulePrewarm,
	modeLabels,
	buildPalette,
	setLanguage,
	resolveLanguage,
	applyI18n,
});

sessionsPanel = setupSessionsPanel({
	invoke,
	prefs,
	i18n,
	chatDir: CHAT_DIR,
	untitledLabel: UNTITLED,
	workspaceCwd,
	getThreads: () => threads,
	getActiveThreadId: () => activeThreadId,
	getRunningThreads: () => runningThreads,
	runnerById,
	switchThread,
	getPermissionModeValue: () => permissionMode.value,
	setMode,
	resumeSession,
	rawTitle,
	getBotCache: () => botsUi.getBotCache(),
	getBotSessionMap: () => botsUi.botSessionMap(),
	appPrompt,
	updateThread,
	setThreads: (next) => { threads = next; },
	setTitle,
	renderThreadTabs,
	getStateMessages: () => state.messages,
	onNewThread: () => document.querySelector("#new-thread")?.click(),
});

// Boot with one open thread tab holding the current (fresh) globals.
{
	const { threads: next, id } = nextThreadId(createThreads());
	threads = addThread(next, {
		id,
		title: UNTITLED,
		sessionId: null,
		state,
		artifacts,
		artifactLinks,
		review,
		streamed: false,
	});
	activeThreadId = id;
	renderThreadTabs();
}

for (const button of navButtons) {
	button.addEventListener("click", () => showView(button.dataset.view));
}
railPanes.syncTerminalUi();
railPanes.setupWebPanes();
setupMultiAgentStudio({ openChat: (url) => railPanes.openMultiChat(url), getWebUrl: () => railPanes.captureMultiChatUrl() });
setupSwarmStudio({ openChat: (url) => railPanes.openMultiChat(url), getWebUrl: () => railPanes.captureMultiChatUrl(), exit: () => showRailTab("preview"), invoke });
// Minimal UI opens on Preview (Plan sits above it).
if (document.documentElement.classList.contains("minimal")) showRailTab("preview");
form.addEventListener("submit", (event) => {
	event.preventDefault();
	composerMedia.abortDictation();
	void run();
});
composerMedia.setupComposerAttachments();
composerMedia.setupDictation();
composerMedia.setupVoice();
setupSuggestions();
setupArtifactSearch();
setupQueueClear();
input.addEventListener("keydown", (event) => {
	if (shouldSubmit(event)) {
		event.preventDefault();
		recallIndex = -1;
		void run();
		return;
	}
	// Composer history recall: ↑/↓ in an empty composer browses past
	// prompts; typing something resets the browse position.
	const history = state.promptHistory;
	if (history.length === 0) return;
	if (event.key === "ArrowUp" && input.value === "") {
		event.preventDefault();
		recallIndex =
			recallIndex === -1 ? history.length - 1 : Math.max(0, recallIndex - 1);
		input.value = history[recallIndex];
		resizeInput();
	} else if (event.key === "ArrowDown" && input.value !== "" && recallIndex !== -1) {
		event.preventDefault();
		if (recallIndex === history.length - 1) {
			recallIndex = -1;
			input.value = "";
		} else {
			recallIndex += 1;
			input.value = history[recallIndex];
		}
		resizeInput();
	}
});
input.addEventListener("input", () => {
	if (recallIndex !== -1 && input.value !== state.promptHistory[recallIndex]) {
		recallIndex = -1; // user typed over the recalled prompt
	}
});
input.addEventListener("input", resizeInput);
permissionMode.addEventListener("change", () => {
	prefs.set("mode", permissionMode.value);
	if (["acceptEdits", "default", "bypassPermissions"].includes(permissionMode.value)) prefs.set("workMode", permissionMode.value);
	syncAppSwitch();
	metaMode.textContent = i18n(modeLabels[permissionMode.value]);
	document.querySelector("#sb-mode").textContent = i18n(modeLabels[permissionMode.value]);
	updateSignatureAccess();
	if (document.documentElement.classList.contains("ui-signature")) showToast(i18n("Access mode: {mode}", { mode: i18n(modeLabels[permissionMode.value]) }), true);
});
document.addEventListener("nakata-interface-change", () => {
	if (document.documentElement.classList.contains("ui-signature")) showToast("Signature appearance enabled", true);
	else if (toast.dataset.signatureNotice === "true") toast.hidden = true;
});
document.addEventListener("nakata-interface-change", () => renderConversation({ keepPosition: true }));
onboardingStart.addEventListener("click", () => {
	if (onboardingModel.value) {
		modelPicker.value = onboardingModel.value;
		settingsChrome.onModelChange();
	}
	completeOnboarding();
});
onboardingModel.addEventListener("change", () => {
	modelPicker.value = onboardingModel.value;
	settingsChrome.onModelChange();
});
newThreadButton.addEventListener("click", () => newThread());
newThreadWorktreeButton?.addEventListener("click", () =>
	newThread({ worktree: `thread-${Date.now().toString(36)}` }),
);
// Threads whose current run the user stopped: its ending is "you stopped
// it", never a crash report built from the CLI's stderr tail.
const userStopped = new Set();
stopButton.addEventListener("click", () => {
	faceFlash("sad", activeThreadId);
	userStopped.add(activeThreadId);
	void activeRunner().stop();
});

// Palette interactions
paletteInput.addEventListener("input", () => {
	palette.active = 0;
	renderPaletteResults();
});
paletteInput.addEventListener("keydown", (event) => {
	const matches = filterPalette(palette, paletteInput.value);
	if (event.key === "ArrowDown") {
		event.preventDefault();
		palette.active = Math.min(palette.active + 1, matches.length - 1);
		renderPaletteResults();
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		palette.active = Math.max(palette.active - 1, 0);
		renderPaletteResults();
	} else if (event.key === "Enter") {
		event.preventDefault();
		const command = matches[palette.active];
		if (command) runPaletteCommand(command);
	} else if (event.key === "Escape") {
		event.preventDefault();
		closePalette();
	}
});
paletteBackdrop.addEventListener("mousedown", (event) => {
	if (event.target === paletteBackdrop) closePalette();
});

// Global shortcuts live on window so they fire regardless of focus.
const lastActionAt = new Map();
let zoomLevel = Number(prefs.get("zoom", "1")) || 1;
function applyZoom(next) {
	zoomLevel = Math.min(1.6, Math.max(0.7, Math.round(next * 10) / 10));
	document.documentElement.style.zoom = String(zoomLevel);
	prefs.set("zoom", String(zoomLevel));
}
if (zoomLevel !== 1) document.documentElement.style.zoom = String(zoomLevel);
const APP_ACTIONS = {
	palette: () => (palette.open ? closePalette() : openPalette()),
	sidebar: () => toggleLeftPanel(),
	rail: () => toggleRightRail(),
	new: () => newThread(),
	"new-worktree": () => newThread({ worktree: `thread-${Date.now().toString(36)}` }),
	find: () => {
		showRailTab("files");
		const fs = document.querySelector("#file-search");
		fs?.focus();
		fs?.select();
	},
	save: () => void saveActive(),
	settings: () => document.querySelector('.nav-btn[data-view="settings"]')?.click(),
	files: () => showRailTab("files"),
	preview: () => showRailTab("preview"),
	terminal: () => showRailTab("terminal"),
	changes: () => showRailTab("git"),
	"zoom-in": () => applyZoom(zoomLevel + 0.1),
	"zoom-out": () => applyZoom(zoomLevel - 0.1),
	"zoom-reset": () => applyZoom(1),
	reload: () => window.location.reload(),
	"identify-song": () => composerMedia.identifySong(),
};
function runAction(id) {
	const run = APP_ACTIONS[id];
	if (!run) return false;
	const now = Date.now();
	if (now - (lastActionAt.get(id) ?? 0) < 200) return true;
	lastActionAt.set(id, now);
	run();
	return true;
}

listenEvents("nakata://menu", (event) => {
	if (typeof event?.payload === "string") runAction(event.payload);
});

window.addEventListener("keydown", (event) => {
	const meta = event.metaKey || event.ctrlKey;
	const key = event.key.toLowerCase();
	let action = null;
	if (meta && key === "k") action = "palette";
	else if (meta && key === "b") action = "sidebar";
	else if (meta && key === "j") action = "rail";
	else if (meta && key === "n") action = event.shiftKey ? "new-worktree" : "new";
	else if (meta && !event.shiftKey && key === "f") action = "find";
	else if (meta && key === "s") action = "save";
	else if (event.metaKey && key === ",") action = "settings";
	else if (event.metaKey && event.shiftKey && key === "f") action = "files";
	else if (event.metaKey && event.shiftKey && key === "d") action = "changes";
	else if (event.metaKey && (key === "=" || key === "+")) action = "zoom-in";
	else if (event.metaKey && key === "-") action = "zoom-out";
	else if (event.metaKey && key === "0") action = "zoom-reset";
	else if (event.metaKey && !event.shiftKey && key === "r") action = "reload";
	if (!action || (settingsDialog.open && action !== "settings")) return;
	event.preventDefault();
	runAction(action);
});
document.querySelectorAll("[data-prompt]").forEach((button) => {
	button.addEventListener("click", () => {
		input.value = button.dataset.prompt;
		resizeInput();
		input.focus();
	});
});

// Prefs applied at boot
const savedWorkspace = prefs.get("workspace", "~");
workspace.value = savedWorkspace;
settingsWorkspace.value = savedWorkspace;
markActiveProject();
document.querySelector("#account-label-2").textContent = accountLabel.textContent;
settingsChrome.applyLanguage(prefs.get("uiLang", "system"));
const settingsSteps = document.querySelector("#settings-steps");
if (settingsSteps) settingsSteps.value = chainsFoldedByDefault() ? "folded" : "open";
settingsSteps?.addEventListener("change", () => {
	prefs.set("stepsDefault", settingsSteps.value);
	chainOverrides.clear();
	renderConversation({ keepPosition: true });
});
const savedTheme = prefs.get("theme", "dark");
settingsTheme.value = savedTheme;
settingsChrome.applyTheme(savedTheme);
void settingsChrome.refreshEngineLabel();

setMode(prefs.get("mode", prefs.get("onboarded", "0") === "1" ? "acceptEdits" : "chat"));

if (prefs.get("onboarded", "0") !== "1") {
	onboarding.hidden = false;
	onboardingWorkspace.value = savedWorkspace;
	onboardingModel.value = modelPicker.value;
	onboardingStart.focus();
}

void refreshAuth(true);
buildPalette();
invoke("is_sandboxed")
	.then((sandboxed) => {
		if (!sandboxed) return;
		appSandboxed = true;
		const termTab = document.querySelector('[data-rail-tab="terminal"]');
		if (termTab) termTab.hidden = true;
		const tp = document.querySelector("#terminal-pane");
		if (tp) tp.hidden = true;
		buildPalette();
	})
	.catch(() => {});
populateModelPicker();
void loadModelCatalog();
settingsChrome.populateOnboardingModel();
renderLedger();
renderTabs();
renderArtifacts();
renderStatusBar();
void loadRoot();
void loadSessions();
syncSuggestionPills();
railPanes.setupResizers();
settingsChrome.setupCtxPopover();
input.focus();

const revealWindow = () => {
	try {
		const win =
			window.__TAURI__?.window?.getCurrentWindow?.() ??
			window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
		if (win?.show) {
			win.show();
		} else if (window.__TAURI__?.window?.getCurrentWindow) {
			window.__TAURI__.window.getCurrentWindow().show();
		} else if (window.__TAURI_INTERNALS__?.invoke) {
			window.__TAURI_INTERNALS__.invoke("plugin:window|show", {});
		}
	} catch {}
};
window.addEventListener("load", revealWindow);
requestAnimationFrame(() => requestAnimationFrame(revealWindow));
setTimeout(revealWindow, 3000);

// ---- Side views (Settings, Artifacts, …): a visible ✕ and Esc go back -----
{
	const sessionsBtn = () => document.querySelector('.nav-btn[data-view="sessions"]');
	const backToSessions = () => sessionsBtn()?.click();
	for (const view of document.querySelectorAll(".panel-view")) {
		if (view.id === "sessions-view") continue;
		const head = view.querySelector(".panel-head");
		if (!head || head.querySelector(".panel-close")) continue;
		const close = document.createElement("button");
		close.type = "button";
		close.className = "panel-close";
		close.setAttribute("aria-label", "Close");
		close.title = "Close (Esc)";
		close.textContent = "✕";
		close.addEventListener("click", backToSessions);
		head.append(close);
	}
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || event.defaultPrevented) return;
		const open = [...document.querySelectorAll(".panel-view")].find(
			(v) => v.id !== "sessions-view" && !v.hidden,
		);
		if (!open) return;
		if (document.querySelector(".bots-overlay:not([hidden]), [role=dialog]:not([hidden]) :focus")) return;
		backToSessions();
	});
}
