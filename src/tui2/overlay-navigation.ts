// Keyboard overlay navigation, interrupt unwinding, and swarm-inspector
// key routing extracted from src/tui2/entry.ts's applyAction dispatcher.

import {
	type InspectableDetail,
	type InspectableSession,
	sessionWorkerLabel,
} from "../director/session-list.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { modelCatalogDisplayName } from "../provider/index.ts";
import { type ModelPanelView, modelPanelFilteredList } from "./models-panel.ts";
import type { WirePickerState } from "./mouse-effects.ts";
import type { QuestionAction } from "./question-state.ts";
import type { SwarmInspectorNavState } from "./session-ops-controller.ts";
import { handleSessionPickerKey } from "./session-panel-model.ts";
import { handleThemePickerKey } from "./shared/theme-picker.ts";
import type { PermissionPrompt } from "./shared/types.ts";
import {
	currentView,
	popView,
	pushView,
	type SwarmViewKind,
	swarmFrame,
	workerFrame,
} from "./swarm-nav.ts";
import type {
	AnswerOverlayView,
	BtwOverlayView,
	DiffViewerView,
	EffortPickerView,
	HelpPanelView,
	ImageWizardView,
	InsightsPanelView,
	ModelPickerView,
	SessionConflictView,
	SessionPanelView,
	SessionPickerView,
	SkillPickerView,
	ThemePickerView,
	WhatsAppSetupView,
	WireInboxView,
} from "./view.ts";
import { filteredSessionPanelItems, filteredSessionPickerItems } from "./view.ts";

export interface ReverseSearchState {
	query: string;
	results: string[];
	selected: number;
}

export interface OverlayHistoryNavDeps {
	getReverseSearch: () => ReverseSearchState | null;
	getBtwOverlay: () => BtwOverlayView | null;
	getAnswerOverlay: () => AnswerOverlayView | null;
	getImageWizard: () => ImageWizardView | null;
	handleImageWizardKey: (key: string) => void;
	getPermission: () => PermissionPrompt | null;
	getPermissionIndex: () => number;
	setPermissionIndex: (index: number) => void;
	hasQuestion: () => boolean;
	handleQuestionAction: (action: QuestionAction) => void;
	getThemePicker: () => ThemePickerView | null;
	getModelPicker: () => ModelPickerView | null;
	getEffortPicker: () => EffortPickerView | null;
	getSkillPicker: () => SkillPickerView | null;
	getSessionConflict: () => SessionConflictView | null;
	getSessionPicker: () => SessionPickerView | null;
	loadSessionPickerDetail: (sp: SessionPickerView) => void;
	getHelpPanel: () => HelpPanelView | null;
	getSwarmInspector: () => SwarmInspectorNavState | null;
	inspectorRowCount: () => number;
	getSessionPanel: () => SessionPanelView | null;
	loadSessionDetail: (sp: SessionPanelView) => void;
	getInsightsPanel: () => InsightsPanelView | null;
	getInsightsPanelMax: (panel: InsightsPanelView) => number;
	getModelPanel: () => ModelPanelView | null;
}

function filteredModelPickerCount(mp: ModelPickerView): number {
	const q = mp.query.trim().toLowerCase();
	if (!q) return mp.models.length;
	return mp.models.filter((id) =>
		`${id} ${modelCatalogDisplayName(id)}`.toLowerCase().includes(q),
	).length;
}

/**
 * Route Up (`prev`) / Down (`next`) navigation across all open TUI overlays.
 * Returns `true` when an overlay consumed the event, or `false` so the caller
 * falls through to composer command-history navigation.
 */
export function handleOverlayHistoryNav(
	dir: "prev" | "next",
	deps: OverlayHistoryNavDeps,
): boolean {
	const reverseSearch = deps.getReverseSearch();
	if (reverseSearch) {
		reverseSearch.selected =
			dir === "prev"
				? Math.max(0, reverseSearch.selected - 1)
				: Math.min(Math.max(0, reverseSearch.results.length - 1), reverseSearch.selected + 1);
		return true;
	}
	const btwOverlay = deps.getBtwOverlay();
	if (btwOverlay) {
		btwOverlay.scroll = dir === "prev" ? Math.max(0, btwOverlay.scroll - 1) : btwOverlay.scroll + 1;
		return true;
	}
	const answerOverlay = deps.getAnswerOverlay();
	if (answerOverlay) {
		answerOverlay.scroll =
			dir === "prev" ? Math.max(0, answerOverlay.scroll - 1) : answerOverlay.scroll + 1;
		return true;
	}
	if (deps.getImageWizard()) {
		deps.handleImageWizardKey(dir === "prev" ? "\x1b[A" : "\x1b[B");
		return true;
	}
	if (deps.getPermission()) {
		const idx = deps.getPermissionIndex();
		deps.setPermissionIndex(dir === "prev" ? Math.max(0, idx - 1) : Math.min(2, idx + 1));
		return true;
	}
	if (deps.hasQuestion()) {
		deps.handleQuestionAction({ type: dir === "prev" ? "up" : "down" });
		return true;
	}
	const themePicker = deps.getThemePicker();
	if (themePicker) {
		handleThemePickerKey(themePicker, dir === "prev" ? "\x1b[A" : "\x1b[B");
		return true;
	}
	const modelPicker = deps.getModelPicker();
	if (modelPicker) {
		const maxIdx = Math.max(0, filteredModelPickerCount(modelPicker) - 1);
		modelPicker.selected =
			dir === "prev"
				? Math.min(maxIdx, Math.max(0, modelPicker.selected - 1))
				: Math.min(maxIdx, modelPicker.selected + 1);
		return true;
	}
	const effortPicker = deps.getEffortPicker();
	if (effortPicker) {
		effortPicker.selected =
			dir === "prev"
				? Math.max(0, effortPicker.selected - 1)
				: Math.min(effortPicker.levels.length - 1, effortPicker.selected + 1);
		return true;
	}
	const skillPicker = deps.getSkillPicker();
	if (skillPicker) {
		skillPicker.selected =
			dir === "prev"
				? Math.max(0, skillPicker.selected - 1)
				: Math.min(skillPicker.skills.length - 1, skillPicker.selected + 1);
		return true;
	}
	const sessionConflict = deps.getSessionConflict();
	if (sessionConflict) {
		sessionConflict.selected = (
			dir === "prev"
				? Math.max(0, sessionConflict.selected - 1)
				: Math.min(2, sessionConflict.selected + 1)
		) as 0 | 1 | 2;
		return true;
	}
	const sessionPicker = deps.getSessionPicker();
	if (sessionPicker) {
		if (!sessionPicker.renaming && !sessionPicker.confirmDelete && !sessionPicker.confirmImport) {
			if (dir === "prev") {
				sessionPicker.selected = Math.max(0, sessionPicker.selected - 1);
			} else {
				const visibleLen = filteredSessionPickerItems(sessionPicker).length;
				sessionPicker.selected = Math.min(Math.max(0, visibleLen - 1), sessionPicker.selected + 1);
			}
			deps.loadSessionPickerDetail(sessionPicker);
		}
		return true;
	}
	const helpPanel = deps.getHelpPanel();
	if (helpPanel) {
		const activeLen =
			helpPanel.tab === 0
				? 0
				: (helpPanel.data.sections[helpPanel.tab - 1]?.commands.length ?? 0);
		const maxIdx = Math.max(0, activeLen - 1);
		helpPanel.selected =
			dir === "prev"
				? Math.min(maxIdx, Math.max(0, helpPanel.selected - 1))
				: Math.min(maxIdx, helpPanel.selected + 1);
		return true;
	}
	const swarmInspector = deps.getSwarmInspector();
	if (swarmInspector) {
		// Inspector owns up/down: move selection on list/session
		// levels, scroll the worker detail view.
		const cur = currentView(swarmInspector.stack);
		if (cur.kind === "worker") {
			swarmInspector.scroll =
				dir === "prev" ? Math.max(0, swarmInspector.scroll - 1) : swarmInspector.scroll + 1;
		} else {
			swarmInspector.selected =
				dir === "prev"
					? Math.max(0, swarmInspector.selected - 1)
					: Math.min(Math.max(0, deps.inspectorRowCount() - 1), swarmInspector.selected + 1);
			swarmInspector.scroll = 0;
			swarmInspector.confirmCancel = null;
		}
		return true;
	}
	const sessionPanel = deps.getSessionPanel();
	if (sessionPanel) {
		if (dir === "prev") {
			sessionPanel.index = Math.max(0, sessionPanel.index - 1);
		} else {
			const filtered = filteredSessionPanelItems(sessionPanel);
			sessionPanel.index = Math.min(Math.max(0, filtered.length - 1), sessionPanel.index + 1);
		}
		deps.loadSessionDetail(sessionPanel);
		return true;
	}
	const insightsPanel = deps.getInsightsPanel();
	if (insightsPanel) {
		if (dir === "prev") {
			if (insightsPanel.focus === "content") {
				const cur = insightsPanel.scroll ?? 0;
				if (cur > 0) insightsPanel.scroll = cur - 1;
				else insightsPanel.focus = "tabs";
			}
		} else {
			const max = deps.getInsightsPanelMax(insightsPanel);
			if (insightsPanel.focus === "tabs") {
				insightsPanel.focus = "content";
			} else if (max > 0) {
				insightsPanel.scroll = Math.min(max, (insightsPanel.scroll ?? 0) + 1);
			}
		}
		return true;
	}
	const modelPanel = deps.getModelPanel();
	if (modelPanel) {
		const filtered = modelPanelFilteredList(modelPanel);
		if (modelPanel.tab === "catalog") {
			const maxIdx = Math.max(0, filtered.catalog.length - 1);
			modelPanel.catalogSelected =
				dir === "prev"
					? Math.min(maxIdx, Math.max(0, modelPanel.catalogSelected - 1))
					: Math.min(maxIdx, modelPanel.catalogSelected + 1);
		} else {
			const maxIdx = Math.max(0, filtered.ollama.length - 1);
			modelPanel.ollamaSelected =
				dir === "prev"
					? Math.min(maxIdx, Math.max(0, modelPanel.ollamaSelected - 1))
					: Math.min(maxIdx, modelPanel.ollamaSelected + 1);
		}
		return true;
	}
	return false;
}

export interface OverlayInterruptDeps {
	getReverseSearch: () => ReverseSearchState | null;
	setReverseSearch: (next: ReverseSearchState | null) => void;
	getBtwOverlay: () => BtwOverlayView | null;
	dismissBtwOverlay: () => void;
	getAnswerOverlay: () => AnswerOverlayView | null;
	setAnswerOverlay: (next: AnswerOverlayView | null) => void;
	getImageWizard: () => ImageWizardView | null;
	handleImageWizardKey: (key: string) => void;
	getWhatsAppSetup: () => WhatsAppSetupView | null;
	dismissWhatsAppSetup: () => void;
	getPendingVideoFlags: () => string | null;
	setPendingVideoFlags: (flags: string | null) => void;
	turnState: Pick<TurnState, "apply">;
	getThemePicker: () => ThemePickerView | null;
	setThemePicker: (next: ThemePickerView | null) => void;
	getModelPicker: () => ModelPickerView | null;
	setModelPicker: (next: ModelPickerView | null) => void;
	clearPendingCothinkModel: () => void;
	getEffortPicker: () => EffortPickerView | null;
	setEffortPicker: (next: EffortPickerView | null) => void;
	getSkillPicker: () => SkillPickerView | null;
	setSkillPicker: (next: SkillPickerView | null) => void;
	getSessionConflict: () => SessionConflictView | null;
	resolveSessionConflictCancel: () => void;
	getSessionPicker: () => SessionPickerView | null;
	setSessionPicker: (next: SessionPickerView | null) => void;
	loadSessionPickerDetail: (sp: SessionPickerView) => void;
	getHelpPanel: () => HelpPanelView | null;
	setHelpPanel: (next: HelpPanelView | null) => void;
	getSessionPanel: () => SessionPanelView | null;
	setSessionPanel: (next: SessionPanelView | null) => void;
	getSwarmInspector: () => SwarmInspectorNavState | null;
	closeSwarmInspector: () => void;
	getInsightsPanel: () => InsightsPanelView | null;
	setInsightsPanel: (next: InsightsPanelView | null) => void;
	getModelPanel: () => ModelPanelView | null;
	setModelPanel: (next: ModelPanelView | null) => void;
	getWirePicker: () => WirePickerState | null;
	setWirePicker: (next: WirePickerState | null) => void;
	getDiffViewer: () => DiffViewerView | null;
	setDiffViewer: (next: DiffViewerView | null) => void;
	getWireInbox: () => WireInboxView | null;
	setWireInbox: (next: WireInboxView | null) => void;
	getPermission: () => PermissionPrompt | null;
	hasQuestion: () => boolean;
	handleQuestionAction: (action: QuestionAction) => void;
}

/**
 * Unwind the topmost active modal/overlay on `interrupt` (Esc).
 * Returns `true` if an overlay/modal handled the interrupt; `false` if no
 * overlay was open (caller may then abort a busy turn).
 */
export function handleOverlayInterrupt(deps: OverlayInterruptDeps): boolean {
	if (deps.getReverseSearch()) {
		deps.setReverseSearch(null);
		return true;
	}
	if (deps.getBtwOverlay()) {
		deps.dismissBtwOverlay();
		return true;
	}
	if (deps.getAnswerOverlay()) {
		deps.setAnswerOverlay(null);
		return true;
	}
	if (deps.getImageWizard()) {
		deps.handleImageWizardKey("\x1b");
		return true;
	}
	if (deps.getWhatsAppSetup()) {
		deps.dismissWhatsAppSetup();
		return true;
	}
	if (deps.getPendingVideoFlags()) {
		deps.setPendingVideoFlags(null);
		deps.turnState.apply({
			type: "system",
			content: "Video wizard cancelled.",
			isError: false,
		});
		return true;
	}
	const themePicker = deps.getThemePicker();
	if (themePicker) {
		if (handleThemePickerKey(themePicker, "\x1b")) deps.setThemePicker(null);
		return true;
	}
	const modelPicker = deps.getModelPicker();
	if (modelPicker) {
		if (modelPicker.query.length > 0) {
			modelPicker.query = "";
			modelPicker.selected = 0;
		} else {
			deps.setModelPicker(null);
			// Cancelling the model picker must also clear a pending /cothink
			// flow, otherwise pendingCothinkModel stays set and the NEXT
			// ordinary /model selection is hijacked into the cothink path.
			deps.clearPendingCothinkModel();
		}
		return true;
	}
	if (deps.getEffortPicker()) {
		deps.setEffortPicker(null);
		// Same guard for the second step of the cothink wizard.
		deps.clearPendingCothinkModel();
		return true;
	}
	if (deps.getSkillPicker()) {
		deps.setSkillPicker(null);
		return true;
	}
	if (deps.getSessionConflict()) {
		deps.resolveSessionConflictCancel();
		return true;
	}
	const sessionPicker = deps.getSessionPicker();
	if (sessionPicker) {
		const res = handleSessionPickerKey(sessionPicker, "\x1b");
		if (res.close) deps.setSessionPicker(null);
		else deps.loadSessionPickerDetail(sessionPicker);
		return true;
	}
	if (deps.getHelpPanel()) {
		deps.setHelpPanel(null);
		return true;
	}
	const sessionPanel = deps.getSessionPanel();
	if (sessionPanel) {
		if (sessionPanel.filtering) {
			sessionPanel.filtering = false;
			sessionPanel.filter = "";
		} else if (sessionPanel.confirmDelete) {
			sessionPanel.confirmDelete = null;
		} else {
			deps.setSessionPanel(null);
		}
		return true;
	}
	const swarmInspector = deps.getSwarmInspector();
	if (swarmInspector) {
		// Esc walks back without ever pausing execution: worker →
		// session → list → close (exact parent scroll restore).
		if (swarmInspector.confirmCancel) {
			swarmInspector.confirmCancel = null;
		} else if (swarmInspector.stack.length > 1) {
			const popped = popView(swarmInspector.stack);
			swarmInspector.stack = popped.stack;
			swarmInspector.selected = 0;
			swarmInspector.scroll = 0;
			swarmInspector.confirmCancel = null;
		} else {
			deps.closeSwarmInspector();
		}
		return true;
	}
	if (deps.getInsightsPanel()) {
		deps.setInsightsPanel(null);
		return true;
	}
	const modelPanel = deps.getModelPanel();
	if (modelPanel) {
		if (modelPanel.pullPrompt) {
			modelPanel.pullPrompt = false;
			modelPanel.pullInput = "";
		} else {
			deps.setModelPanel(null);
		}
		return true;
	}
	if (deps.getWirePicker()) {
		deps.setWirePicker(null);
		return true;
	}
	if (deps.getDiffViewer()) {
		deps.setDiffViewer(null);
		return true;
	}
	if (deps.getWireInbox()) {
		deps.setWireInbox(null);
		return true;
	}
	const permission = deps.getPermission();
	if (permission) {
		permission.resolve("deny");
		return true;
	}
	if (deps.hasQuestion()) {
		deps.handleQuestionAction({ type: "escape" });
		return true;
	}
	return false;
}

export interface SwarmInspectorOverlayKeyDeps {
	getSwarmInspector: () => SwarmInspectorNavState | null;
	inspectorSessions: () => InspectableSession[];
	inspectorDetail: () => InspectableDetail | null;
	closeSwarmInspector: () => void;
	requestRender: () => void;
}

/**
 * Handle Swarm Inspector overlay shortcuts (`d`/`D` cancel arm, `q`/Alt+A close,
 * ←/→ drill-down/worker cycle, Home/`g` top, PageUp/PageDown scroll).
 * Returns `true` when consumed so `overlayCtl` is not invoked.
 */
export function handleSwarmInspectorOverlayKey(
	key: string,
	deps: SwarmInspectorOverlayKeyDeps,
): boolean {
	const swarmInspector = deps.getSwarmInspector();
	if (!swarmInspector) return false;
	if (key === "d" || key === "D") {
		// Arm cancel for the selected running session (sessionPanel
		// `d` delete convention); Enter confirms, Esc disarms.
		const cur = currentView(swarmInspector.stack);
		const entry =
			cur.kind === "main"
				? deps.inspectorSessions()[swarmInspector.selected]
				: cur.kind === "swarm"
					? deps.inspectorDetail()
					: undefined;
		if (entry && entry.status === "running") {
			swarmInspector.confirmCancel = entry.id;
		}
		deps.requestRender();
		return true;
	}
	if (key === "q" || key === "\x1ba" || key === "\x1bA") {
		deps.closeSwarmInspector();
		deps.requestRender();
		return true;
	}
	if (key === "\x1b[D" || key === "\x1b[C") {
		const cur = currentView(swarmInspector.stack);
		if (cur.kind === "worker") {
			const d = deps.inspectorDetail();
			if (d && d.workers.length > 0) {
				const curPos = d.workers.findIndex((w) => w.index === cur.workerIndex);
				const base = curPos >= 0 ? curPos : 0;
				const nextPos =
					key === "\x1b[C"
						? (base + 1) % d.workers.length
						: (base - 1 + d.workers.length) % d.workers.length;
				const nextW = d.workers[nextPos]!;
				const popped = popView(swarmInspector.stack).stack;
				swarmInspector.stack = pushView(
					popped,
					workerFrame(d.id, nextW.index, sessionWorkerLabel(d.kind, nextW.type, nextW.index)),
				);
				swarmInspector.selected = nextPos;
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
				deps.requestRender();
				return true;
			}
		} else if (cur.kind === "swarm") {
			if (key === "\x1b[D") {
				const popped = popView(swarmInspector.stack);
				swarmInspector.stack = popped.stack;
				swarmInspector.selected = 0;
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
				deps.requestRender();
				return true;
			}
			const d = deps.inspectorDetail();
			const w = d?.workers[swarmInspector.selected];
			if (d && w) {
				swarmInspector.stack = pushView(
					swarmInspector.stack,
					workerFrame(d.id, w.index, sessionWorkerLabel(d.kind, w.type, w.index)),
				);
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
				deps.requestRender();
				return true;
			}
		} else if (cur.kind === "main" && key === "\x1b[C") {
			const sel = deps.inspectorSessions()[swarmInspector.selected];
			if (sel) {
				swarmInspector.stack = pushView(
					swarmInspector.stack,
					swarmFrame(sel.id, sel.kind as SwarmViewKind, sel.label),
				);
				swarmInspector.selected = 0;
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
				deps.requestRender();
				return true;
			}
		}
	}
	if (key === "\x1b[H" || key === "\x1bOH" || key === "g") {
		swarmInspector.scroll = 0;
		deps.requestRender();
		return true;
	}
	if (key === "\x1b[5~" || key === "\x1b[6~") {
		const delta = key === "\x1b[5~" ? -10 : 10;
		swarmInspector.scroll = Math.max(0, swarmInspector.scroll + delta);
		deps.requestRender();
		return true;
	}
	return false;
}
