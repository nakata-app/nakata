// Centralized interactive TUI2 overlay/modal state store extracted from
// src/tui2/entry.ts. Consolidates all modal/picker slots under a
// single source of truth for `hasAnyOpen()` (fixing mouse-passthrough and
// swarm-submit overlay-drift bugs), question truncation & lifecycle, and
// teardown of abortable overlays (/btw).

import type { ModelPanelView } from "./models-panel.ts";
import type { WirePickerState } from "./mouse-effects.ts";
import type { ReverseSearchState } from "./overlay-navigation.ts";
import {
	applyQuestionAction,
	createQuestionState,
	type QuestionAction,
	type QuestionState,
} from "./question-state.ts";
import type { SwarmInspectorNavState } from "./session-ops-controller.ts";
import type { PermissionPrompt, QuestionPrompt } from "./shared/types.ts";
import type {
	AnswerOverlayView,
	BtwOverlayView,
	DiffViewerView,
	EffortPickerView,
	HelpPanelView,
	InsightsPanelView,
	ModelPickerView,
	SessionConflictView,
	SessionPanelView,
	SessionPickerView,
	SkillPickerView,
	ThemePickerView,
	WireInboxView,
} from "./view.ts";

export interface OverlayStoreDeps {
	requestRender: () => void;
}

export interface OverlayAccessors {
	getReverseSearch: () => ReverseSearchState | null;
	setReverseSearch: (next: ReverseSearchState | null) => void;
	getBtwOverlay: () => BtwOverlayView | null;
	setBtwOverlay: (next: BtwOverlayView | null) => void;
	getBtwAbort: () => AbortController | null;
	setBtwAbort: (next: AbortController | null) => void;
	dismissBtwOverlay: () => void;
	getAnswerOverlay: () => AnswerOverlayView | null;
	setAnswerOverlay: (next: AnswerOverlayView | null) => void;
	getThemePicker: () => ThemePickerView | null;
	setThemePicker: (next: ThemePickerView | null) => void;
	getModelPicker: () => ModelPickerView | null;
	setModelPicker: (next: ModelPickerView | null) => void;
	getModelPanel: () => ModelPanelView | null;
	setModelPanel: (next: ModelPanelView | null) => void;
	getEffortPicker: () => EffortPickerView | null;
	setEffortPicker: (next: EffortPickerView | null) => void;
	getSkillPicker: () => SkillPickerView | null;
	setSkillPicker: (next: SkillPickerView | null) => void;
	getHelpPanel: () => HelpPanelView | null;
	setHelpPanel: (next: HelpPanelView | null) => void;
	getCronPanel?: () => CronPanelState | null;
	setCronPanel?: (next: CronPanelState | null) => void;
	getSessionConflict: () => SessionConflictView | null;
	setSessionConflict: (next: SessionConflictView | null) => void;
	getSessionPicker: () => SessionPickerView | null;
	setSessionPicker: (next: SessionPickerView | null) => void;
	getSessionPanel: () => SessionPanelView | null;
	setSessionPanel: (next: SessionPanelView | null) => void;
	getSwarmInspector: () => SwarmInspectorNavState | null;
	setSwarmInspector: (next: SwarmInspectorNavState | null) => void;
	getInsightsPanel: () => InsightsPanelView | null;
	setInsightsPanel: (next: InsightsPanelView | null) => void;
	getWirePicker: () => WirePickerState | null;
	setWirePicker: (next: WirePickerState | null) => void;
	getWireInbox: () => WireInboxView | null;
	setWireInbox: (next: WireInboxView | null) => void;
	getDiffViewer: () => DiffViewerView | null;
	setDiffViewer: (next: DiffViewerView | null) => void;
	getPermission: () => PermissionPrompt | null;
	getPermissionIndex: () => number;
	setPermissionIndex: (index: number) => void;
	getQuestion: () => QuestionPrompt | null;
	setQuestion: (next: QuestionPrompt | null) => void;
	hasQuestion: () => boolean;
	setQuestionState: (next: QuestionState | null) => void;
	getPendingScheduleWhen: () => string | null;
	setPendingScheduleWhen: (when: string | null) => void;
	getPendingCothinkModel: () => string | null;
	setPendingCothinkModel: (model: string | null) => void;
	clearPendingCothinkModel: () => void;
}

export interface CronPanelState {
	selected: number;
	confirmCancel: string | null;
	statusNote: string | null;
}

export interface TuiOverlayStore {
	permission: PermissionPrompt | null;
	permissionIndex: number;
	question: QuestionPrompt | null;
	questionState: QuestionState | null;
	modelPicker: ModelPickerView | null;
	modelPanel: ModelPanelView | null;
	effortPicker: EffortPickerView | null;
	skillPicker: SkillPickerView | null;
	themePicker: ThemePickerView | null;
	helpPanel: HelpPanelView | null;
	cronPanel: CronPanelState | null;
	sessionPicker: SessionPickerView | null;
	sessionConflict: SessionConflictView | null;
	diffViewer: DiffViewerView | null;
	sessionPanel: SessionPanelView | null;
	swarmInspector: SwarmInspectorNavState | null;
	insightsPanel: InsightsPanelView | null;
	wirePicker: WirePickerState | null;
	wireInbox: WireInboxView | null;
	btwOverlay: BtwOverlayView | null;
	btwAbort: AbortController | null;
	answerOverlay: AnswerOverlayView | null;
	reverseSearch: ReverseSearchState | null;
	pendingScheduleWhen: string | null;
	pendingCothinkModel: string | null;
	hasAnyOpen: (opts?: { excludeSwarmInspector?: boolean }) => boolean;
	hasPendingWizard: () => boolean;
	currentQuestionState: () => QuestionState | null;
	openQuestion: (prompt: QuestionPrompt) => void;
	handleQuestionAction: (action: QuestionAction) => void;
	dismissBtw: () => void;
	closeSessionOverlaysForConflict: () => void;
	dispose: () => void;
	readonly accessors: OverlayAccessors;
}

export function createOverlayStore(deps: OverlayStoreDeps): TuiOverlayStore {
	const store: TuiOverlayStore = {
		permission: null,
		permissionIndex: 0,
		question: null,
		questionState: null,
		modelPicker: null,
		modelPanel: null,
		effortPicker: null,
		skillPicker: null,
		themePicker: null,
		helpPanel: null,
		cronPanel: null,
		sessionPicker: null,
		sessionConflict: null,
		diffViewer: null,
		sessionPanel: null,
		swarmInspector: null,
		insightsPanel: null,
		wirePicker: null,
		wireInbox: null,
		btwOverlay: null,
		btwAbort: null,
		answerOverlay: null,
		reverseSearch: null,
		pendingScheduleWhen: null,
		pendingCothinkModel: null,

		hasAnyOpen(opts) {
			return (
				store.permission !== null ||
				store.question !== null ||
				store.modelPicker !== null ||
				store.modelPanel !== null ||
				store.effortPicker !== null ||
				store.skillPicker !== null ||
				store.themePicker !== null ||
				store.helpPanel !== null ||
				store.cronPanel !== null ||
				store.sessionConflict !== null ||
				store.sessionPicker !== null ||
				store.sessionPanel !== null ||
				(!opts?.excludeSwarmInspector && store.swarmInspector !== null) ||
				store.insightsPanel !== null ||
				store.wirePicker !== null ||
				store.diffViewer !== null ||
				store.wireInbox !== null ||
				store.btwOverlay !== null ||
				store.answerOverlay !== null ||
				store.reverseSearch !== null
			);
		},

		hasPendingWizard() {
			return Boolean(store.pendingScheduleWhen);
		},

		currentQuestionState() {
			if (!store.question) {
				store.questionState = null;
				return null;
			}
			if (!store.questionState || store.questionState.prompt !== store.question) {
				store.questionState = createQuestionState(store.question);
			}
			return store.questionState;
		},

		openQuestion(q) {
			store.question = {
				...q,
				question: q.question.slice(0, 64_000),
				header: q.header?.slice(0, 4_000),
				options: q.options.slice(0, 100).map((option) => ({
					label: option.label.slice(0, 8_000),
					description: option.description?.slice(0, 8_000),
					preview: option.preview?.slice(0, 16_000),
				})),
			};
			store.questionState = createQuestionState(store.question);
			deps.requestRender();
		},

		handleQuestionAction(action) {
			const active = store.currentQuestionState();
			if (!active) return;
			const transition = applyQuestionAction(active, action);
			store.questionState = transition.state;
			if (transition.resolution !== undefined) {
				const resolve = active.prompt.resolve;
				store.question = null;
				store.questionState = null;
				resolve(transition.resolution);
			}
			deps.requestRender();
		},

		dismissBtw() {
			store.btwAbort?.abort();
			store.btwAbort = null;
			store.btwOverlay = null;
		},

		closeSessionOverlaysForConflict() {
			store.sessionPicker = null;
			store.sessionPanel = null;
		},

		dispose() {
			store.btwAbort?.abort();
			store.btwAbort = null;
		},

		accessors: null as unknown as OverlayAccessors,
	};

	const accessors: OverlayAccessors = {
		getReverseSearch: () => store.reverseSearch,
		setReverseSearch: (next) => {
			store.reverseSearch = next;
		},
		getBtwOverlay: () => store.btwOverlay,
		setBtwOverlay: (next) => {
			store.btwOverlay = next;
		},
		getBtwAbort: () => store.btwAbort,
		setBtwAbort: (next) => {
			store.btwAbort = next;
		},
		dismissBtwOverlay: () => store.dismissBtw(),
		getAnswerOverlay: () => store.answerOverlay,
		setAnswerOverlay: (next) => {
			store.answerOverlay = next;
		},
		getThemePicker: () => store.themePicker,
		setThemePicker: (next) => {
			store.themePicker = next;
		},
		getModelPicker: () => store.modelPicker,
		setModelPicker: (next) => {
			store.modelPicker = next;
		},
		getModelPanel: () => store.modelPanel,
		setModelPanel: (next) => {
			store.modelPanel = next;
		},
		getEffortPicker: () => store.effortPicker,
		setEffortPicker: (next) => {
			store.effortPicker = next;
		},
		getSkillPicker: () => store.skillPicker,
		setSkillPicker: (next) => {
			store.skillPicker = next;
		},
		getHelpPanel: () => store.helpPanel,
		setHelpPanel: (next) => {
			store.helpPanel = next;
		},
		getCronPanel: () => store.cronPanel,
		setCronPanel: (next) => {
			store.cronPanel = next;
		},
		getSessionConflict: () => store.sessionConflict,
		setSessionConflict: (next) => {
			store.sessionConflict = next;
		},
		getSessionPicker: () => store.sessionPicker,
		setSessionPicker: (next) => {
			store.sessionPicker = next;
		},
		getSessionPanel: () => store.sessionPanel,
		setSessionPanel: (next) => {
			store.sessionPanel = next;
		},
		getSwarmInspector: () => store.swarmInspector,
		setSwarmInspector: (next) => {
			store.swarmInspector = next;
		},
		getInsightsPanel: () => store.insightsPanel,
		setInsightsPanel: (next) => {
			store.insightsPanel = next;
		},
		getWirePicker: () => store.wirePicker,
		setWirePicker: (next) => {
			store.wirePicker = next;
		},
		getWireInbox: () => store.wireInbox,
		setWireInbox: (next) => {
			store.wireInbox = next;
		},
		getDiffViewer: () => store.diffViewer,
		setDiffViewer: (next) => {
			store.diffViewer = next;
		},
		getPermission: () => store.permission,
		getPermissionIndex: () => store.permissionIndex,
		setPermissionIndex: (index) => {
			store.permissionIndex = index;
		},
		getQuestion: () => store.question,
		setQuestion: (next) => {
			store.question = next;
		},
		hasQuestion: () => Boolean(store.question),
		setQuestionState: (next) => {
			store.questionState = next;
		},
		getPendingScheduleWhen: () => store.pendingScheduleWhen,
		setPendingScheduleWhen: (when) => {
			store.pendingScheduleWhen = when;
		},
		getPendingCothinkModel: () => store.pendingCothinkModel,
		setPendingCothinkModel: (model) => {
			store.pendingCothinkModel = model;
		},
		clearPendingCothinkModel: () => {
			store.pendingCothinkModel = null;
		},
	};
	(store as { accessors: OverlayAccessors }).accessors = accessors;

	return store;
}
