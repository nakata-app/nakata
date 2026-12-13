/**
 * TUI2 interactive slash-command dispatcher. Routes local TUI pickers, overlays,
 * session/model/theme/voice commands, and falls back to the shared command
 * registry via `dispatchCommand`.
 */

import { spawnSync } from "node:child_process";
import {
	buildGoalKickoffPrompt,
	formatGoalElapsed,
	formatGoalRecord,
	GOAL_MAX_LEN,
	isGoalClearWord,
} from "../commands/builtin/goal.ts";
import { DISMISS_ON_ESC_COMMANDS } from "../commands/builtin/help.ts";
import { stylistCommand } from "../commands/builtin/stylist.ts";
import { dispatchCommand } from "../commands/dispatch.ts";
import { harvestSessions } from "../corrections/session-harvest.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { modelCatalog } from "../provider/index.ts";
import { localOllamaBase } from "../provider/vision.ts";
import { sourceFromArg } from "../session/external-import.ts";
import { loadSessionMeta } from "../session/meta.ts";
import { appendMessage, listSessions } from "../session/store.ts";
import { loadSkills } from "../skills/index.ts";
import {
	VIDEO_ASPECTS_BY_MODEL,
	VIDEO_DURATIONS,
	VIDEO_MODEL_LABELS,
	VIDEO_RESOLUTIONS,
	type VideoModel,
} from "../video/studio.ts";
import { type LoraResult, startLoraBridge } from "../voice/lora.ts";
import { copyToClipboard } from "./clipboard.ts";
import type { createLoopController } from "./loop-controller.ts";
import type { ModelController } from "./model-controller.ts";
import type { ModelPanelView } from "./models-panel.ts";
import type { MouseMode } from "./mouse-mode.ts";
import { createQuestionState, type QuestionState } from "./question-state.ts";
import {
	hydrateSessionPreviews,
	type SessionBrowserDeps,
	startSessionPanelSearchIndex,
} from "./session-browser.ts";
import type { SessionLifecycleController } from "./session-lifecycle.ts";
import { buildHelpPanelData } from "./shared/help-panel.ts";
import type { TuiRuntime } from "./shared/index.tsx";
import type { QuestionPrompt } from "./shared/types.ts";
import type { ComposerEditState } from "./shared/vim.ts";
import type {
	AnswerOverlayView,
	DiffViewerView,
	EffortPickerView,
	HelpPanelView,
	ImageWizardView,
	InsightsTab,
	ModelPickerView,
	SessionPanelView,
	SessionPickerView,
	SessionTabsHitMap,
	SkillPickerView,
	ThemePickerView,
} from "./view.ts";
import type { WireAgent } from "./wire-presence.ts";

export interface WhatsAppWizardState {
	step: "form" | "pairing" | "done" | "error";
	cc: string;
	number: string;
	field: 0 | 1;
	quickSel: number;
	qr: string;
	status: string;
	error: string;
}

export interface WirePickerState {
	peers: Array<{ id: string; hostname: string; client?: string; live: string }>;
	selected: number;
}

export interface LoraPendingState {
	spoken: string;
	error: string | null;
	resolve: (result: LoraResult) => void;
}

export interface SlashDispatchDeps {
	runtime: TuiRuntime;
	turnState: TurnState;
	loopCtl: ReturnType<typeof createLoopController>;
	modelCtl: ModelController;
	sessionCtl: SessionLifecycleController;
	sessionBrowser: SessionBrowserDeps;
	editState: ComposerEditState;
	themeNames: () => string[];
	loadedThemeName: () => string;
	getEffort: () => string;
	getMouseMode: () => MouseMode;
	applyMouseMode: (mode: MouseMode) => void;
	applyTheme: (name: string) => void;
	sessionId: () => string;
	isBusy: () => boolean;
	setBusy: (busy: boolean, startMs?: number) => void;
	isPttBusy: () => boolean;
	pttCancelRecording: () => void;
	submit: (
		text: string,
		effortOverride?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode",
		internalSystem?: boolean,
	) => void;
	delegateTerminal: (command?: string) => Promise<void>;
	startBtw: (sideQuestion: string) => void;
	runManualCompact: () => void;
	runRecap: (args: string[]) => void;
	openSwarmInspector: (opts?: { preferActive?: boolean }) => void;
	openSessionPicker: (initialQuery?: string, initialTab?: "local" | "all" | "external") => void;
	loadSessionPickerDetail: (sp: SessionPickerView) => void;
	loadSessionDetail: (sp: SessionPanelView) => void;
	openInsights: (tab: InsightsTab) => void;
	wizardMouseEnter: () => void;
	refreshWirePresence: () => void;
	getWireAgents: () => WireAgent[];
	getWireDockOpen: () => boolean;
	setWireDockOpen: (open: boolean) => void;
	setHoveredWirePeerId: (id: string | null) => void;
	setWirePicker: (picker: WirePickerState | null) => void;
	getSessionTabsOpen: () => boolean;
	setSessionTabsOpen: (open: boolean) => void;
	setHoveredSessionTabId: (id: string | null) => void;
	setLastSessionTabsHitMap: (map: SessionTabsHitMap | null) => void;
	getVimEnabled: () => boolean;
	setVimEnabled: (enabled: boolean) => void;
	setAnswerOverlay: (overlay: AnswerOverlayView | null) => void;
	setImageWizard: (wizard: ImageWizardView | null) => void;
	setWhatsAppSetup: (wizard: WhatsAppWizardState | null) => void;
	getQuestion: () => QuestionPrompt | null;
	setQuestion: (q: QuestionPrompt | null) => void;
	setQuestionState: (qs: QuestionState | null) => void;
	getPendingVideoFlags: () => string | null;
	setPendingVideoFlags: (flags: string | null) => void;
	getPendingScheduleWhen: () => string | null;
	setPendingScheduleWhen: (when: string | null) => void;
	setPendingCothinkModel: (model: string | null) => void;
	setModelPicker: (picker: ModelPickerView | null) => void;
	setModelPanel: (panel: ModelPanelView | null) => void;
	setThemePicker: (picker: ThemePickerView | null) => void;
	setEffortPicker: (picker: EffortPickerView | null) => void;
	setSkillPicker: (picker: SkillPickerView | null) => void;
	setHelpPanel: (panel: HelpPanelView | null) => void;
	setDiffViewer: (viewer: DiffViewerView | null) => void;
	getSessionPicker: () => SessionPickerView | null;
	getSessionPanel: () => SessionPanelView | null;
	setSessionPanel: (panel: SessionPanelView | null) => void;
	getVoiceInputEnabled: () => boolean;
	setVoiceInputEnabled: (enabled: boolean) => void;
	getLoraBridge: () => ReturnType<typeof startLoraBridge> | null;
	setLoraBridge: (bridge: ReturnType<typeof startLoraBridge> | null) => void;
	setLoraPending: (pending: LoraPendingState | null) => void;
	voiceOutRef: { current: boolean };
	requestRender: () => void;
}

/**
 * Dispatch a slash command typed in the TUI2 composer. Returns true if the
 * input was handled as a slash command (including unknown-command feedback),
 * false if the caller should proceed as a normal turn.
 */
export function dispatchTuiSlashCommand(text: string, deps: SlashDispatchDeps): boolean {
	const { runtime, turnState, loopCtl, modelCtl, sessionCtl, requestRender } = deps;

	const emitSystem = (content: string, isError = false): true => {
		turnState.apply({ type: "system", content, isError });
		requestRender();
		return true;
	};

	// A slash command means the user moved on: don't hijack an unrelated
	// command with pending /video or /schedule prompts.
	deps.setPendingVideoFlags(null);
	deps.setPendingScheduleWhen(null);

	const [name, ...args] = text.slice(1).split(/\s+/).filter((a) => a.length > 0);
	if (!name) return false;

	if (name === "thinking") {
		const arg = args[0]?.toLowerCase();
		if (arg === "on" || arg === "show" || arg === "1") {
			turnState.setCollapsed("thinking", false);
			return emitSystem("Thinking: on (Ctrl+P to hide).");
		}
		if (arg === "off" || arg === "hide" || arg === "0") {
			turnState.setCollapsed("thinking", true);
			return emitSystem("Thinking: off (Ctrl+P to show).");
		}
		if (!arg) {
			turnState.toggleCollapsed("thinking");
			return emitSystem(
				turnState.thinkingCollapsed
					? "Thinking: off (Ctrl+P to show)."
					: "Thinking: on (Ctrl+P to hide).",
			);
		}
		return emitSystem(`Invalid value: "${arg}". Usage: /thinking on | off.`, true);
	}

	if (name === "peers" && args.length === 0) {
		const next = !deps.getWireDockOpen();
		deps.setWireDockOpen(next);
		if (next) deps.refreshWirePresence();
		else deps.setHoveredWirePeerId(null);
		requestRender();
		return true;
	}

	if (name === "tabs") {
		const arg = args[0]?.toLowerCase();
		const next =
			arg === "on" || arg === "show" || arg === "open" || arg === "1"
				? true
				: arg === "off" || arg === "hide" || arg === "close" || arg === "0"
					? false
					: !deps.getSessionTabsOpen();
		deps.setSessionTabsOpen(next);
		if (!next) {
			deps.setHoveredSessionTabId(null);
			deps.setLastSessionTabsHitMap(null);
		}
		requestRender();
		return true;
	}

	if (name === "continue") {
		const latest = listSessions(runtime.ctx.cwd)[0];
		if (latest) sessionCtl.activateSession(latest.id);
		else emitSystem("No prior session to continue.");
		return true;
	}

	if (name === "resume" || name === "switch" || name === "conversation" || name === "r") {
		if (args.length === 0) {
			deps.openSessionPicker();
		} else if (args.length === 1) {
			const token = args[0]!;
			const extSrc = sourceFromArg(token);
			if (extSrc) {
				deps.openSessionPicker(`@${extSrc}`, "external");
			} else {
				const ok = sessionCtl.activateSession(token, undefined, {
					silentNotFound: !/^\d+$/.test(token),
				});
				if (!ok && !/^\d+$/.test(token)) {
					deps.openSessionPicker(token);
				}
			}
		} else {
			const extSrc = sourceFromArg(args[0]!);
			if (extSrc) {
				sessionCtl.activateExternalSession(extSrc, args.slice(1).join(" "));
			} else {
				deps.openSessionPicker(args.join(" "));
			}
		}
		return true;
	}

	if (name === "fork" || name === "branch") {
		sessionCtl.forkAndActivateSession(deps.sessionId(), runtime.ctx.cwd);
		return true;
	}

	if (name === "tree") {
		sessionCtl.branchSession(args[0] === undefined ? Number.NaN : Number(args[0]));
		return true;
	}

	if (name === "vim") {
		const next = !deps.getVimEnabled();
		deps.setVimEnabled(next);
		deps.editState.vimMode = next ? "normal" : "insert";
		deps.editState.vimOperator = null;
		return emitSystem(`Vim mode ${next ? "on" : "off"}.`);
	}

	if (name === "clear") {
		sessionCtl.startFreshSession();
		return true;
	}

	if (name === "copy") {
		const last = [...turnState.snapshot().rows]
			.reverse()
			.find(
				(row) =>
					row.kind === "assistant" &&
					row.status === "complete" &&
					row.content.trim().length > 0,
			);
		if (!last) return emitSystem("Nothing to copy yet.");
		copyToClipboard(last.content);
		return emitSystem(`Copied last response to clipboard (${last.content.length} chars).`);
	}

	if (name === "btw") {
		deps.startBtw(args.join(" ").trim());
		return true;
	}

	if (name === "answer") {
		const rows = turnState.snapshot().rows;
		const lastAssistant = [...rows].reverse().find(
			(row) => row.kind === "assistant" && row.status === "complete",
		);
		if (lastAssistant && lastAssistant.content.trim()) {
			deps.setAnswerOverlay({ text: lastAssistant.content, scroll: 0 });
			requestRender();
			return true;
		}
		return emitSystem("No completed model response to show yet.", true);
	}

	if (name === "compact") {
		deps.runManualCompact();
		return true;
	}

	if (name === "recap") {
		deps.runRecap(args);
		return true;
	}

	if (name === "loop") {
		loopCtl.configureLoop(text, args);
		return true;
	}

	if (name === "goal") {
		if (args.length === 0) {
			const goal = loopCtl.activeGoal();
			const paused = loopCtl.goalPaused();
			return emitSystem(
				goal
					? `Goal active: ${goal.condition} (${goal.iterations} check(s), ${formatGoalElapsed(Date.now() - goal.setAt)})${paused ? " · paused" : ""}`
					: "No goal set. /goal <condition> to set one.",
			);
		}
		if (args.length === 1 && isGoalClearWord(args[0] ?? "")) {
			const prior = loopCtl.clearGoal();
			loopCtl.setGoalPaused(false);
			if (prior) {
				try {
					appendMessage(runtime.session, {
						type: "system",
						content: formatGoalRecord("clear", prior.condition),
					});
				} catch {
					/* best-effort audit record */
				}
			}
			return emitSystem(prior ? `Goal cleared: ${prior.condition}` : "No goal set.");
		}
		const condition = text.replace(/^\s*\/goal\s+/i, "").trim();
		if (condition.length > GOAL_MAX_LEN) {
			return emitSystem(
				`Goal condition is limited to ${GOAL_MAX_LEN} characters (got ${condition.length}).`,
				true,
			);
		}
		loopCtl.stopLoop();
		loopCtl.setActiveGoal({ condition, iterations: 0, setAt: Date.now(), judgeErrors: 0 });
		loopCtl.setGoalPaused(false);
		try {
			appendMessage(runtime.session, {
				type: "system",
				content: formatGoalRecord("set", condition),
			});
		} catch {
			/* best-effort audit record */
		}
		turnState.apply({
			type: "system",
			content: `Goal set: ${condition}\n  Nakata keeps working until it holds. /goal clear to stop early; Esc pauses.`,
			isError: false,
		});
		deps.submit(buildGoalKickoffPrompt(condition));
		return true;
	}

	if (name === "image" && args.length === 0) {
		deps.setImageWizard({
			step: "model",
			model: "flux",
			mode: "t2i",
			stylist: false,
			sel: 3,
			dropInput: "",
			paths: [],
			prompt: "",
			promptCursor: 0,
			aspect: "3:4",
			resolution: "4K",
			settingsRow: 0,
			saveDefault: false,
			status: "",
			error: "",
			enhancing: false,
			assistErr: "",
			deha: null,
			dehaSel: 1,
			refImages: [],
		});
		deps.wizardMouseEnter();
		requestRender();
		return true;
	}

	if (name === "whatsapp" && args.length === 0) {
		deps.setWhatsAppSetup({
			step: "form",
			cc: "90",
			number: "",
			field: 0,
			quickSel: 0,
			qr: "",
			status: "",
			error: "",
		});
		requestRender();
		return true;
	}

	if (name === "taste" && args.length === 0) {
		const q: QuestionPrompt = {
			question: "What would you like to do with your coding taste?",
			header: "Taste",
			options: [
				{ label: "Status", description: "show learned preferences and active rules" },
				{ label: "Learn from history", description: "scan prior sessions for lasting preferences" },
				{ label: "Export", description: "write personal preferences to a portable file" },
			],
			multiSelect: false,
			allowFreeText: false,
			skipReview: true,
			resolve: (labels) => {
				deps.setQuestion(null);
				deps.setQuestionState(null);
				const choice = labels[0];
				if (choice === "Learn from history") {
					try {
						const s = harvestSessions({ cwd: runtime.ctx.cwd });
						emitSystem(
							`✓ Learned coding taste from ${s.sessions} session${s.sessions === 1 ? "" : "s"}: ${s.evidence} preference${s.evidence === 1 ? "" : "s"} found, ${s.promoted} active rule${s.promoted === 1 ? "" : "s"}.`,
						);
					} catch (e) {
						emitSystem(`Taste learning failed: ${(e as Error).message}`, true);
					}
				} else {
					const sub = choice === "Export" ? "export" : "status";
					void runtime.ctx.runSlashCommand?.("taste", [sub]).then((res) => {
						emitSystem(res.content, !!res.isError);
					});
				}
			},
		};
		deps.setQuestion(q);
		deps.setQuestionState(createQuestionState(q));
		requestRender();
		return true;
	}

	if (name === "video" && args.length === 0) {
		const models = Object.keys(VIDEO_MODEL_LABELS) as VideoModel[];
		deps.setQuestion({
			question: "Video model:",
			header: "/video · step 1/4",
			options: models.map((m) => ({
				label: m,
				description: VIDEO_MODEL_LABELS[m],
			})),
			multiSelect: false,
			allowFreeText: false,
			resolve: (labels) => {
				deps.setQuestion(null);
				const chosenModel = labels[0] as VideoModel | undefined;
				if (!chosenModel) return;
				deps.setQuestion({
					question: "Duration (seconds):",
					header: "/video · step 2/4",
					options: VIDEO_DURATIONS.map((d) => ({ label: String(d) })),
					multiSelect: false,
					allowFreeText: false,
					resolve: (labels2) => {
						deps.setQuestion(null);
						const chosenDuration = labels2[0];
						if (!chosenDuration) return;
						deps.setQuestion({
							question: "Resolution:",
							header: "/video · step 3/4",
							options: VIDEO_RESOLUTIONS.map((r) => ({ label: r })),
							multiSelect: false,
							allowFreeText: false,
							resolve: (labels3) => {
								deps.setQuestion(null);
								const chosenRes = labels3[0];
								if (!chosenRes) return;
								deps.setQuestion({
									question: "Aspect ratio:",
									header: "/video · step 4/4",
									options: VIDEO_ASPECTS_BY_MODEL[chosenModel].map((a) => ({ label: a })),
									multiSelect: false,
									allowFreeText: false,
									resolve: (labels4) => {
										deps.setQuestion(null);
										const chosenAspect = labels4[0];
										if (!chosenAspect) return;
										deps.setPendingVideoFlags(
											`--model ${chosenModel} --duration ${chosenDuration} --res ${chosenRes} --aspect ${chosenAspect}`,
										);
										emitSystem(
											`Video set: ${chosenModel} · ${chosenDuration}s · ${chosenRes} · ${chosenAspect}. ` +
												"Drag & drop a reference image (image-to-video) or a motion-reference video " +
												"(camera movement, seedance only) into the input now if you want one, then " +
												"type your video prompt and press Enter. Esc cancels.",
										);
									},
								});
								requestRender();
							},
						});
						requestRender();
					},
				});
				requestRender();
			},
		});
		requestRender();
		return true;
	}

	if (name === "cothink" && args.length === 0) {
		const models = modelCatalog();
		if (models.length === 0) return true;
		deps.setPendingCothinkModel("");
		deps.setModelPicker({
			models,
			current: runtime.model,
			query: "",
			selected: Math.max(0, models.indexOf(runtime.model)),
			test: undefined,
		});
		requestRender();
		return true;
	}

	if (name === "model") {
		if (args[0]) {
			modelCtl.applyModel(args[0]);
			return true;
		}
		const models = modelCatalog();
		if (models.length === 0) return true;
		deps.setModelPicker({
			models,
			current: runtime.model,
			query: "",
			selected: Math.max(0, models.indexOf(runtime.model)),
			test: undefined,
		});
		requestRender();
		return true;
	}

	if (name === "models" && args.length === 0) {
		const models = modelCatalog();
		if (models.length === 0) return true;
		const panel: ModelPanelView = {
			tab: "catalog",
			focus: "tabs",
			current: runtime.model,
			catalog: models,
			catalogQuery: "",
			catalogSelected: Math.max(0, models.indexOf(runtime.model)),
			ollamaStatus: "checking",
			ollamaBase: localOllamaBase(),
			ollamaModels: [],
			ollamaSelected: 0,
			ollamaQuery: "",
			pullPrompt: false,
			pullInput: "",
			pullState: null,
		};
		deps.setModelPanel(panel);
		modelCtl.refreshOllamaModels(panel);
		requestRender();
		return true;
	}

	if (name === "theme") {
		if (args[0]) {
			deps.applyTheme(args[0]);
			return true;
		}
		const names = deps.themeNames();
		const currentTheme = deps.loadedThemeName();
		deps.setThemePicker({
			names,
			current: currentTheme,
			query: "",
			selected: Math.max(0, names.indexOf(currentTheme)),
		});
		requestRender();
		return true;
	}

	if (name === "effort") {
		const levels = ["low", "medium", "high", "xhigh", "max", "ultracode"];
		if (args[0]) {
			if (levels.includes(args[0])) modelCtl.applyEffort(args[0]);
			else emitSystem(`Invalid effort level: "${args[0]}". Valid levels: ${levels.join(", ")}.`, true);
			return true;
		}
		const current = deps.getEffort();
		deps.setEffortPicker({
			levels,
			current,
			selected: Math.max(0, levels.indexOf(current)),
		});
		requestRender();
		return true;
	}

	if (name === "schedule" && args.length === 0) {
		const q: QuestionPrompt = {
			question: "Run once at:",
			header: "/schedule",
			options: [
				{ label: "30m", description: "in 30 minutes" },
				{ label: "1h", description: "in 1 hour" },
				{ label: "5h", description: "in 5 hours" },
				{ label: "23:00", description: "tonight at 23:00 (or tomorrow if past)" },
			],
			multiSelect: false,
			allowFreeText: true,
			resolve: (labels) => {
				deps.setQuestion(null);
				const when = labels[0]?.trim();
				if (!when) return;
				deps.setPendingScheduleWhen(when);
				turnState.apply({
					type: "system",
					content: `Time set: ${when}. Now type the task and press Enter (Esc cancels).`,
					isError: false,
				});
			},
		};
		deps.setQuestion(q);
		deps.setQuestionState(createQuestionState(q));
		requestRender();
		return true;
	}

	if (name === "mouse") {
		const arg = args[0]?.toLowerCase();
		if (arg === "select" || arg === "full" || arg === "copy" || arg === "off" || arg === "native") {
			deps.applyMouseMode(arg === "native" ? "off" : arg);
			return true;
		}
		if (arg) {
			return emitSystem(`Unknown mouse mode "${arg}". Use: /mouse select | full | copy | native | off.`, true);
		}
		const q: QuestionPrompt = {
			question: "Pick mouse mode:",
			header: `Mouse · current: ${deps.getMouseMode()}`,
			options: [
				{ label: "select", description: "Nakata selection band on drag (no auto-copy); Shift+drag = native copy; wheel scrolls." },
				{ label: "full", description: "Nakata click/drag events (header fold, timestamps); no drag-copy; native selection limited." },
				{ label: "copy", description: "Nakata click events + drag-select copies the text to the clipboard." },
				{ label: "native", description: "Terminal-managed drag selection, scrollback and Cmd+C; Nakata mouse tracking disabled." },
				{ label: "off", description: "Alias for native: terminal handles mouse normally." },
			],
			multiSelect: false,
			allowFreeText: false,
			resolve: (labels) => {
				deps.setQuestion(null);
				const pick = labels[0];
				if (
					pick === "select" ||
					pick === "full" ||
					pick === "copy" ||
					pick === "off" ||
					pick === "native"
				) {
					deps.applyMouseMode(pick === "native" ? "off" : pick);
				}
			},
		};
		deps.setQuestion(q);
		deps.setQuestionState(createQuestionState(q));
		requestRender();
		return true;
	}

	if (name === "skills" && args.length === 0) {
		const metas = loadSkills(runtime.ctx.cwd);
		if (metas.length === 0) {
			return emitSystem("No skills found. Add SKILL.md files to ~/.nakata/skills/<name>/");
		}
		deps.setSkillPicker({
			skills: metas.map((sm) => ({
				name: sm.name,
				description: sm.description,
			})),
			selected: 0,
		});
		requestRender();
		return true;
	}

	if (name === "help" && args.length === 0) {
		const data = buildHelpPanelData(
			runtime.commandRegistry.infos().map((c) => ({
				name: c.name,
				description: c.description,
				source: c.source,
			})),
		);
		deps.setHelpPanel({ data, tab: 0, selected: 0 });
		requestRender();
		return true;
	}

	if (name === "diff") {
		const staged = args.includes("--staged") || args.includes("--cached");
		try {
			const r = spawnSync("git", ["diff", ...(staged ? ["--staged"] : [])], {
				cwd: runtime.ctx.cwd,
				encoding: "utf8",
				timeout: 10_000,
				maxBuffer: 2_000_000,
			});
			const clipped = ((r.stdout as string) ?? "").slice(0, 1_900_000).trim();
			const raw = r.error
				? `${clipped}${clipped ? "\n" : ""}[diff capped or failed: ${r.error.message}]`
				: clipped || "(no diff)";
			deps.setDiffViewer({ diff: raw, scroll: 0, lastG: false });
		} catch {
			deps.setDiffViewer({ diff: "git diff failed.", scroll: 0, lastG: false });
		}
		requestRender();
		return true;
	}

	if (name === "swarms") {
		deps.openSwarmInspector();
		return true;
	}

	if (name === "sessions") {
		const sessions = listSessions(runtime.ctx.cwd, undefined, {
			includeFirstUserLine: false,
		});
		const sp: SessionPanelView = {
			sessions: sessions.map((s) => ({
				id: s.id,
				seq: s.seq,
				mtimeMs: s.mtimeMs,
				createdAt: s.createdAt,
				closedAt: s.closedAt,
				firstUserLine: s.firstUserLine,
			})),
			index: 0,
			filter: "",
			filtering: false,
			confirmDelete: null,
			detail: null,
			detailLoading: null,
		};
		deps.setSessionPanel(sp);
		startSessionPanelSearchIndex(sp, deps.sessionBrowser);
		hydrateSessionPreviews(
			runtime.ctx.cwd,
			sp.sessions,
			() => {
				const cur = deps.getSessionPanel();
				return cur !== null && cur === sp;
			},
			() => requestRender(),
			(row: { id: string; title?: string }) => {
				row.title = loadSessionMeta(runtime.ctx.cwd, row.id).title;
			},
		);
		deps.loadSessionDetail(sp);
		requestRender();
		return true;
	}

	if ((name === "status" || name === "usage" || name === "stats") && args.length === 0) {
		deps.openInsights(name as InsightsTab);
		return true;
	}

	if (name === "voice" && (args.length === 0 || ["on", "tap", "off", "lora"].includes(args[0]!))) {
		const currentVoice = deps.getVoiceInputEnabled();
		const currentBridge = deps.getLoraBridge();
		const enabled = args[0] === "off" || (args[0] === "lora" && args[1] === "off")
			? false
			: args[0] === "on"
				? true
				: args.length === 0
					? !(currentVoice || currentBridge)
					: true;
		deps.pttCancelRecording();
		try {
			if (!enabled) {
				currentBridge?.stop();
				deps.setLoraBridge(null);
				deps.setVoiceInputEnabled(false);
				deps.voiceOutRef.current = false;
				turnState.apply({ type: "system", content: "GPT Live voice input and the HTML/iPhone Lora bridge are off.", isError: false });
			} else {
				if (!currentBridge) {
					deps.setLoraBridge(startLoraBridge({
						available: () =>
							!deps.isBusy() &&
							!deps.isPttBusy() &&
							!deps.getQuestion() &&
							!deps.getPendingVideoFlags() &&
							!deps.getPendingScheduleWhen() &&
							!loopCtl.armedFlag(),
						session: () => deps.sessionId(),
						command: (promptText) => new Promise<LoraResult>((resolve) => {
							deps.setLoraPending({ spoken: "", error: null, resolve });
							deps.submit(
								`Lora üzerinden sesli istek. Aynı oturum bağlamını kullan. Sonucu kısa Türkçe söyle; kod bloklarını okuma. İstek:\n${promptText}`,
							);
						}),
					}));
				}
				deps.setVoiceInputEnabled(true);
				const terminalHint = process.env.SSH_CONNECTION || process.env.SSH_TTY
					? "Tap Start talking on the GPT Live HTML page on your phone."
					: "With an empty draft, Space starts/stops GPT Live dictation. The GPT Live HTML/iPhone client can also speak into this exact session.";
				turnState.apply({
					type: "system",
					content: `GPT Live voice is on and the HTML/iPhone Lora bridge is linked to this session. ${terminalHint} Turn off: /voice off.`,
					isError: false,
				});
			}
		} catch (error) {
			turnState.apply({
				type: "system",
				content: `Could not open the voice connection: ${error instanceof Error ? error.message : String(error)}. If another session is connected, run /voice off there first.`,
				isError: true,
			});
		}
		requestRender();
		return true;
	}

	if (name === "voice" && args[0] === "output") {
		deps.voiceOutRef.current = false;
		return emitSystem(
			"Spoken replies are owned by GPT Live in the HTML/iPhone experience. Local terminal TTS is disabled for /voice.",
		);
	}

	if (name === "listen" || name === "wake") {
		return emitSystem(
			"Local STT/wake-word voice has been retired. Use /voice on for GPT Live terminal dictation and the GPT Live HTML/iPhone bridge.",
		);
	}

	if (name === "stylist" || name === "director") {
		const labels = ["Nano", "GPT Image 2", "Auto"];
		deps.setQuestion({
			question: "Choose the image generation engine for this look:",
			header: "AI Director · Generation engine",
			options: [
				{ label: labels[0], description: "Nano Banana Pro · high-fidelity fashion output" },
				{ label: labels[1], description: "OpenAI image generation/editing" },
				{ label: labels[2], description: "Let the director choose; currently prefers Nano Banana Pro" },
			],
			multiSelect: false,
			allowFreeText: false,
			resolve: (selected) => {
				deps.setQuestion(null);
				const picked = selected[0];
				if (!picked) return;
				const engine =
					picked === labels[1] ? "gpt-image-2" : picked === labels[2] ? "auto" : "nano";
				const cmdArgs: string[] = [];
				for (let i = 0; i < args.length; i++) {
					if (args[i] === "--engine") {
						i++;
						continue;
					}
					cmdArgs.push(args[i]!);
				}
				cmdArgs.push("--engine", engine);
				deps.setBusy(true, Date.now());
				turnState.apply({
					type: "system",
					content: `AI Director running · engine ${engine}…`,
					isError: false,
				});
				requestRender();
				void stylistCommand
					.execute(
						{ args: cmdArgs, raw: `/director ${cmdArgs.join(" ")}` },
						runtime.getLiveContext(),
					)
					.then((result) => {
						turnState.apply({
							type: "system",
							content: result.content,
							isError: !!result.isError,
						});
					})
					.finally(() => {
						deps.setBusy(false);
						requestRender();
					});
			},
		});
		requestRender();
		return true;
	}

	if (name === "subtitle" && args.length === 0) {
		void (async () => {
			const ask = (q: {
				question: string;
				header?: string;
				options: { label: string; description?: string }[];
			}): Promise<string | undefined> =>
				new Promise((resolve) => {
					deps.setQuestion({
						question: q.question,
						header: q.header,
						options: q.options,
						multiSelect: false,
						allowFreeText: true,
						resolve: (selected) => resolve(selected[0]),
					});
					requestRender();
				});
			const sourceKind = await ask({
				question: "Choose a subtitle source:",
				header: "Subtitle · Source",
				options: [
					{ label: "Video URL", description: "YouTube or another URL supported by yt-dlp" },
					{ label: "Local file", description: "A video or audio file on this computer" },
					{ label: "Cancel", description: "Do not run anything" },
				],
			});
			if (!sourceKind || sourceKind === "Cancel") {
				deps.setQuestion(null);
				requestRender();
				return;
			}
			const source = await ask({
				question:
					sourceKind === "Video URL"
						? "Enter the video URL:"
						: "Enter the local video or audio path:",
				header: "Subtitle · Source details",
				options: [],
			});
			if (!source || !source.trim()) {
				deps.setQuestion(null);
				requestRender();
				return;
			}
			const languageLabels: Record<string, string> = {
				Turkish: "tr",
				English: "en",
				German: "de",
				French: "fr",
				Spanish: "es",
				Italian: "it",
				Russian: "ru",
				Japanese: "ja",
				Arabic: "ar",
			};
			const languageLabel = await ask({
				question: "Translate subtitles into which language?",
				header: "Subtitle · Target language",
				options: Object.keys(languageLabels).map((label) => ({
					label,
					description: label === "Turkish" ? "default" : undefined,
				})),
			});
			const language = languageLabel ? languageLabels[languageLabel] : undefined;
			if (!language) {
				deps.setQuestion(null);
				requestRender();
				return;
			}
			const embedLabels: Record<string, string> = {
				"Soft subtitles": "soft",
				"Burn into video": "burn",
				"Subtitle files only": "none",
			};
			const embedLabel = await ask({
				question: "How should the subtitles be delivered?",
				header: "Subtitle · Output",
				options: [
					{ label: "Soft subtitles", description: "add a selectable subtitle track" },
					{ label: "Burn into video", description: "make subtitles part of the picture" },
					{ label: "Subtitle files only", description: "create SRT and ASS without changing the video" },
				],
			});
			const embed = embedLabel ? embedLabels[embedLabel] : undefined;
			if (!embed) {
				deps.setQuestion(null);
				requestRender();
				return;
			}
			let local = false;
			if (language === "tr") {
				const translation = await ask({
					question: "Translation method:",
					header: "Subtitle · Translation",
					options: [
						{ label: "AI translation", description: "higher quality with glossary and context" },
						{ label: "Free local translation", description: "offline Opus-MT, English to Turkish only" },
					],
				});
				if (!translation) {
					deps.setQuestion(null);
					requestRender();
					return;
				}
				local = translation === "Free local translation";
			}
			if (source.includes('"')) {
				emitSystem("The source path cannot contain a double quote.", true);
				return;
			}
			deps.setQuestion(null);
			deps.submit(`/subtitle "${source}" ${language} ${embed}${local ? " --local" : ""}`);
		})();
		return true;
	}

	if (name === "wire" && args.length === 1 && args[0]?.toLowerCase() === "peers") {
		const next = !deps.getWireDockOpen();
		deps.setWireDockOpen(next);
		if (next) deps.refreshWirePresence();
		else deps.setHoveredWirePeerId(null);
		requestRender();
		return true;
	}

	if (name === "wire" && args.length === 0) {
		deps.refreshWirePresence();
		const peers = deps
			.getWireAgents()
			.filter((a) => a.status === "online")
			.map(({ id, hostname, client, live }) => ({ id, hostname, client, live }));
		deps.setWirePicker({ peers, selected: 0 });
		return true;
	}

	if (name === "wire" && args[0] === "inbox") {
		return emitSystem("Wire delivers messages directly into this session. Inbox is removed.", true);
	}

	if (name === "terminal") {
		void deps.delegateTerminal(args.join(" ") || undefined);
		return true;
	}

	const dispatchCtx = runtime.getLiveContext();
	const progressId = name === "cothink" ? `cothink-${Date.now()}` : null;
	if (progressId) {
		turnState.apply({ type: "tool_start", id: progressId, name: "Cothink", preview: "Starting benchmark…" });
		requestRender();
		dispatchCtx.onProgress = (line: string) => {
			turnState.apply({ type: "tool_output", id: progressId, chunk: `${line}\n` });
			requestRender();
		};
	}
	void dispatchCommand(runtime.commandRegistry, name, args, text, dispatchCtx)
		.then((result) => {
			if (result.kind === "prompt") {
				deps.submit(
					result.additionalContext
						? `${result.prompt}\n\n${result.additionalContext}`
						: result.prompt,
					result.reasoningEffort,
				);
			} else if (result.kind === "local") {
				turnState.apply({
					type: "system",
					content: result.content,
					isError: !!result.isError,
					dismissOnEsc: DISMISS_ON_ESC_COMMANDS.has(name),
				});
				requestRender();
			} else if (result.kind === "jsx") {
				turnState.apply({
					type: "system",
					content: result.content,
					isError: false,
					dismissOnEsc: DISMISS_ON_ESC_COMMANDS.has(name),
				});
				requestRender();
			} else if (result.kind === "unknown") {
				turnState.apply({
					type: "system",
					content: result.suggestion
						? `Unknown command: /${name}. Did you mean /${result.suggestion}?`
						: `Unknown command: /${name}`,
					isError: true,
				});
				requestRender();
			}
		})
		.catch((error) => {
			turnState.apply({
				type: "system",
				content: error instanceof Error ? error.message : String(error),
				isError: true,
			});
			requestRender();
		})
		.finally(() => {
			if (progressId) {
				turnState.apply({ type: "tool_finish", id: progressId, content: "benchmark complete", isError: false });
				requestRender();
			}
		});
	return true;
}
