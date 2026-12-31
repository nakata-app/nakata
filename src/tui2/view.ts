/**
 * TUI2 frame composition facade: assembles the terminal viewport from
 * extracted view modules (surfaces, timeline, panels, welcome, wire dock) and
 * preserves every public export for callers and tests.
 */

import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { buildActivityStream } from "./activity-model.ts";
import { renderCronPanel, renderScheduleStrip } from "./cron-panel.ts";
import { renderInsightsPanel } from "./insights-panel.ts";
import { ansiVisibleWidth, inlineMarkdown as mdInline } from "./markdown.ts";
import { renderModelPanel } from "./models-panel.ts";
import { clampSelectionRows, highlightSelection } from "./mouse-selection.ts";
import { catMascotEnabled } from "./shared/mascot-mode.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { humanArgHint } from "./shared/reducer.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { sparkleLines } from "./sparkle.ts";
import { sliceTranscriptLines } from "./transcript-layout.ts";
import { renderOverlayPanel } from "./view-chrome.ts";
import {
	buildWirePickerLayout,
	PICKER_ACCENT,
	renderAnswerOverlay,
	renderBtwOverlay,
	renderDiffViewer,
	renderEffortPicker,
	renderHelpPanel,
	renderModelPicker,
	renderPermission,
	renderQuestion,
	renderReverseSearch,
	renderSessionConflict,
	renderSessionPanel,
	renderSessionPicker,
	renderSkillPicker,
	renderSwarmInspectorPanel,
	renderThemePicker,
	renderWireInbox,
	type WirePickerLayout,
} from "./view-panels.ts";
import type { Viewport, ViewState, WireHitMap } from "./view-state.ts";
import {
	paintScreenCanvas,
	renderGoalStatus,
	renderInput,
	renderLedgerHeaderStrip,
	renderMenu,
	renderPttIndicator,
	renderQueued,
	renderRotatingTip,
	renderSessionDiff,
	renderStatusBar,
	renderTurnSummary,
	renderVerdict,
} from "./view-surfaces.ts";
import {
	BOOT_BANNER_PREFIX,
	measureSimpleAssistantRowHeight,
	renderActivity,
	renderActivityBar,
	renderAttachmentCards,
	renderFleetGroup,
	renderShellCommandRail,
	renderToolOverlay,
	renderTranscriptRow,
} from "./view-timeline.ts";
import {
	renderEvaWelcome,
	renderKitty,
	renderLedgerWelcome,
	renderPikachuWelcome,
	renderSailorWelcome,
	renderStudioWelcome,
	renderWelcomeScreen,
	renderZenWelcome,
} from "./view-welcome.ts";
import {
	buildWireDockLayout,
	composeRightWireDock,
	renderWirePresenceBadge,
	WIRE_DOCK_MIN_TERMINAL_WIDTH,
	WIRE_DOCK_WIDTH,
} from "./view-wire-dock.ts";

export { renderCronPanel, renderScheduleStrip } from "./cron-panel.ts";
export type { InsightsPanelView, InsightsRange, InsightsTab } from "./insights-panel.ts";
export { renderInsightsPanel } from "./insights-panel.ts";
export { renderModelPanel } from "./models-panel.ts";
export {
	diffViewerMaxScroll,
	extractSessionSummary,
	filteredSessionPanelItems,
	filteredSessionPickerItems,
	formatPermissionDetail,
	matchedSessionPanelItems,
	matchedSessionPickerItems,
	renderAnswerOverlay,
	renderBtwOverlay,
	renderDiffViewer,
	renderEffortPicker,
	renderHelpPanel,
	renderModelPicker,
	renderPermission,
	renderQuestion,
	renderReverseSearch,
	renderSessionConflict,
	renderSessionPanel,
	renderSessionPicker,
	renderSkillPicker,
	renderSwarmInspectorPanel,
	renderThemePicker,
	renderWireInbox,
	renderWirePicker,
	selectedSessionPanelItem,
	selectedSessionPickerItem,
	shouldAnimateEffortPicker,
} from "./view-panels.ts";
export type {
	AnswerOverlayView,
	BtwOverlayView,
	DiffViewerView,
	EffortPickerView,
	FleetGroupView,
	FleetWorkerView,
	HelpPanelView,
	InsightsPanelHitMap,
	InsightsPanelTabHit,
	ModelPickerView,
	SessionConflictView,
	SessionDetailView,
	SessionPanelView,
	SessionPickerHitMap,
	SessionPickerRow,
	SessionPickerRowHit,
	SessionPickerTabHit,
	SessionPickerView,
	SessionTabHit,
	SessionTabItem,
	SessionTabsHitMap,
	SkillPickerView,
	SwarmInspectorState,
	ThemePickerView,
	ToolOverlayView,
	TurnSummary,
	Viewport,
	ViewState,
	WelcomeSessionCard,
	WireHitEntry,
	WireHitMap,
	WireInboxView,
} from "./view-state.ts";
export {
	decidePasteChip,
	paintScreenCanvas,
	renderGoalStatus,
	renderInput,
	renderMenu,
	renderPttIndicator,
	renderQueued,
	renderRotatingTip,
	renderSessionDiff,
	renderStatusBar,
	renderTurnSummary,
	renderVerdict,
	shiftPasteChip,
	shiftPasteChips,
} from "./view-surfaces.ts";
export {
	type ActivityKind,
	type AttachmentSummary,
	activityColor,
	activityCountsLine,
	activityKind,
	activityPhaseColor,
	describeAttachment,
	editStatFragment,
	groupCountsLine,
	groupExplorationRows,
	isToolCallLine,
	type LiveActivityPhase,
	lastActivityPhase,
	liveActivityPhase,
	liveVerbFor,
	mcpDisplayName,
	measureSimpleAssistantRowHeight,
	ownershipCountsLine,
	parseDiffCounts,
	renderActivity,
	renderActivityBar,
	renderAttachmentCards,
	renderFleetGroup,
	renderFleetSeal,
	renderOwnershipBlock,
	renderOwnershipTree,
	renderShellCommandRail,
	renderTimelineToolRow,
	renderToolOverlay,
	renderTranscriptRow,
} from "./view-timeline.ts";
export { LOGO_LINES } from "./view-welcome.ts";
export { renderWireDock, renderWirePresence, renderWirePresenceBadge } from "./view-wire-dock.ts";

/** Inline markdown: re-exported from markdown.ts for test/back-compat. */
export const inlineMarkdown = mdInline;
export { humanArgHint };

// Foreground sampled from the reference terminal screenshot, 2026-09-13.
const WELCOME_SPARKLE = [147, 155, 142] as const;

const scratchSimpleAssistantRow: TranscriptRow = {
	id: "",
	revision: 0,
	kind: "assistant",
	content: "",
	status: "complete",
};

function measureAssistantRowHeightWithTimestamp(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestampStage: number,
): number | undefined {
	if (
		width < 1 ||
		row.kind !== "assistant" ||
		row.status !== "complete" ||
		theme.presentation === "studio" ||
		theme.presentation === "zen" ||
		theme.presentation === "ledger"
	) {
		return undefined;
	}
	if (row.createdAt === undefined && timestampStage < 1) {
		return measureSimpleAssistantRowHeight(row, width, theme, 0);
	}
	scratchSimpleAssistantRow.content = row.content;
	const bodyHeight = measureSimpleAssistantRowHeight(scratchSimpleAssistantRow, width, theme, 0);
	if (bodyHeight === undefined) return undefined;
	return bodyHeight + (row.createdAt !== undefined ? 1 : 0);
}

/** Compose the full frame: transcript + queued + input + status. */
let toolHoverBlockByScreenRow: number[] = [];

export function toolHoverBlockAtScreenRow(row: number): number | null {
	const block = toolHoverBlockByScreenRow[row];
	return block === undefined || block < 0 ? null : block;
}

export function renderView(state: ViewState, view: Viewport): string[] {
	toolHoverBlockByScreenRow = [];
	const { width, height, theme } = view;
	if (state.diffViewer) {
		return renderDiffViewer(state.diffViewer, width, height, theme).slice(0, height);
	}
	if (state.sessionPanel) {
		return renderSessionPanel(state.sessionPanel, width, height, theme).slice(0, height);
	}
	if (state.swarmInspector) {
		return renderSwarmInspectorPanel(state.swarmInspector, width, height, theme).slice(0, height);
	}
	if (state.insightsPanel) {
		return renderInsightsPanel(state.insightsPanel, width, theme).slice(0, height);
	}
	const statusLines = renderStatusBar(state, width, theme);
	const overlayOwnsInput = Boolean(
		state.question ||
		state.permission ||
		state.modelPicker ||
		state.modelPanel ||
		state.themePicker ||
		state.effortPicker ||
		state.skillPicker ||
		state.helpPanel ||
		state.cronPanel ||
		state.sessionConflict ||
		state.sessionPicker ||
		state.wirePicker ||
		state.wireInbox ||
		state.btwOverlay ||
		state.answerOverlay ||
		state.reverseSearch ||
		state.swarmInspector,
	);
	const inputLinesRaw = overlayOwnsInput
		? []
		: renderInput(
				state.input,
				state.cursor,
				width,
				theme,
				state.chips,
				state.permissionMode,
				state.selection,
				state.animationTimeMs,
				state.isUltra ?? false,
				state.composerTarget,
			);
	const inputLines =
		height <= 5 && inputLinesRaw.length >= 3
			? inputLinesRaw.slice(1, -1)
			: inputLinesRaw;
	const exitHintLines = state.exitHint
		? wrapLine(paint("Press Ctrl+C again to exit", theme.permission), width)
		: [];
	const attachmentLines = overlayOwnsInput
		? []
		: renderAttachmentCards(state.attachments ?? [], width, theme);
	const pttLines = overlayOwnsInput
		? []
		: renderPttIndicator(state.pttActive ?? false, width, theme, state.pttTranscribing, state.voiceInputEnabled);
	const sessionDiffLines = renderSessionDiff(state.sessionDiff, width, theme);
	const goalLines = renderGoalStatus(state.goal, width, theme);
	const scheduleStripLines = overlayOwnsInput
		? []
		: renderScheduleStrip(state.activeSchedules, width, theme, state.scheduleGlyphBlink);
	const compactRunning = state.rows.some(
		(row) => row.kind === "tool" && row.name === "Compact" && row.status === "live",
	);
	const activityLines = overlayOwnsInput || compactRunning
		? []
		: renderActivity(state, width, theme);
	const activitySpacerLines = activityLines.length > 0 ? ["", ""] : [];
	const queuedLines = renderQueued(state.queued ?? [], width, theme, state.busy);
	const verdictLines = renderVerdict(state.completionVerdict, width, theme);
	const turnSummaryLines = state.busy
		? []
		: renderTurnSummary(state.turnSummary, width, theme);
	const turnRailLines = [
		...activitySpacerLines,
		...activityLines,
		...turnSummaryLines,
		...verdictLines,
	];
	const welcomeFooterSpacerLines =
		!overlayOwnsInput &&
		state.menu === null &&
		state.recentSessions !== undefined &&
		(state.transcriptScroll ?? 0) === 0 &&
		state.rows.every((row) => row.kind === "system")
			? [""]
			: [];
	const composerSpacerLines =
		overlayOwnsInput || height < 6 || welcomeFooterSpacerLines.length > 0
			? []
			: [""];
	const tipLines = overlayOwnsInput ? [] : renderRotatingTip(state.rotatingTip, width, theme);
	const fleetAllLines: string[] = [];
	for (const g of state.fleetGroups ?? []) {
		fleetAllLines.push(...renderFleetGroup(g, width, theme, state.fleetFocus, state.animationTimeMs));
	}
	const fleetTrayCap = Math.max(4, Math.floor(height / 3));
	const fleetLines =
		overlayOwnsInput
			? []
			: state.fleetFocus !== null && state.fleetFocus !== undefined || fleetAllLines.length <= fleetTrayCap
				? fleetAllLines
				: [
						...fleetAllLines.slice(0, fleetTrayCap - 1),
						wrapLine(paint(`  … ${fleetAllLines.length - fleetTrayCap + 1} more lines`, theme.system), width)[0]!,
					];
	const planBudget = overlayOwnsInput ? 0 : Math.max(0,
		height - fleetLines.length - inputLines.length - exitHintLines.length - sessionDiffLines.length - goalLines.length - scheduleStripLines.length - statusLines.length - tipLines.length - attachmentLines.length - pttLines.length - 3,
	);
	const fullPlanLines = state.pinnedPlan?.planItems?.length
		? renderTranscriptRow(state.pinnedPlan, width, theme)
		: [];
	const pinnedPlanLines = planBudget > 0
		? fullPlanLines.length <= planBudget
			? fullPlanLines
			: [...fullPlanLines.slice(0, Math.max(0, planBudget - 1)), wrapLine(paint(`  … ${fullPlanLines.length - planBudget + 1} more lines`, theme.system), width)[0]!]
		: [];
	const footerLines = [
		...pinnedPlanLines,
		...inputLines,
		...fleetLines,
		...exitHintLines,
		...sessionDiffLines,
		...goalLines,
		...scheduleStripLines,
		"",
		...statusLines,
		...tipLines,
	];
	const wireAgents = state.wireAgents ?? [];
	const wireDockWide = Boolean(
		state.wireDockOpen &&
		width >= WIRE_DOCK_MIN_TERMINAL_WIDTH &&
		!overlayOwnsInput,
	);
	const wirePresenceLines = wireDockWide
		? []
		: renderWirePresenceBadge(
				wireAgents,
				width,
				theme,
				state.wireDockOpen ? "Alt+P widen" : "Alt+P open",
			);
	const wireDockLayout = wireDockWide
		? buildWireDockLayout(wireAgents, WIRE_DOCK_WIDTH, theme)
		: null;
	const wireDock = wireDockLayout ? wireDockLayout.lines : [];
	const menuLines = state.menu ? renderMenu(state.menu, width, theme) : [];
	const headerStripLines =
		(theme.presentation === "ledger" || theme.presentation === "zen" || theme.presentation === "studio") && !overlayOwnsInput && height >= footerLines.length + 4
			? renderLedgerHeaderStrip(state, width, theme)
			: [];
	const overlayLines: string[] = [];
	let wirePickerLayout: WirePickerLayout | null = null;
	const nonOverlayReserved =
		headerStripLines.length +
		footerLines.length +
		welcomeFooterSpacerLines.length +
		attachmentLines.length +
		pttLines.length +
		turnRailLines.length +
		queuedLines.length +
		composerSpacerLines.length +
		wirePresenceLines.length +
		menuLines.length;
	const panelContentWidth = Math.max(4, width - 6);
	const panelContentHeight = Math.max(1, height - nonOverlayReserved - 3);
	const addPanel = (lines: string[], borderColor?: string): void => {
		overlayLines.push(
			...renderOverlayPanel(lines.slice(0, panelContentHeight), width, theme, borderColor),
		);
	};
	if (state.wireInbox) {
		addPanel(
			renderWireInbox(
				state.wireInbox,
				panelContentWidth,
				panelContentHeight,
				theme,
			),
		);
	} else if (state.reverseSearch) {
		addPanel(
			renderReverseSearch(state.reverseSearch, panelContentWidth, theme),
			theme.system,
		);
	} else if (state.btwOverlay) {
		overlayLines.push(...renderBtwOverlay(state.btwOverlay, width, height, theme));
	} else if (state.answerOverlay) {
		overlayLines.push(...renderAnswerOverlay(state.answerOverlay, width, height, theme));
	} else if (state.modelPicker) {
		addPanel(renderModelPicker(state.modelPicker, panelContentWidth, theme, height), PICKER_ACCENT);
	} else if (state.modelPanel) {
		addPanel(renderModelPanel(state.modelPanel, panelContentWidth, theme, height), PICKER_ACCENT);
	} else if (state.themePicker) {
		addPanel(
			renderThemePicker(
				state.themePicker,
				panelContentWidth,
				theme,
				panelContentHeight,
			),
		);
	} else if (state.effortPicker) {
		addPanel(
			renderEffortPicker(
				state.effortPicker,
				panelContentWidth,
				theme,
				state.animationTimeMs,
			),
			theme.system,
		);
	} else if (state.skillPicker) {
		addPanel(
			renderSkillPicker(
				state.skillPicker,
				panelContentWidth,
				theme,
				panelContentHeight,
			),
		);
	} else if (state.helpPanel) {
		addPanel(
			renderHelpPanel(
				state.helpPanel,
				panelContentWidth,
				panelContentHeight,
				theme,
			),
			theme.system,
		);
	} else if (state.cronPanel) {
		addPanel(
			renderCronPanel(
				state.cronPanel,
				panelContentWidth,
				panelContentHeight,
				theme,
			),
			theme.header,
		);
	} else if (state.sessionConflict) {
		addPanel(renderSessionConflict(state.sessionConflict, panelContentWidth, theme), theme.permission);
	} else if (state.sessionPicker) {
		addPanel(renderSessionPicker(state.sessionPicker, panelContentWidth, theme));
	} else if (state.wirePicker) {
		wirePickerLayout = buildWirePickerLayout(state.wirePicker, panelContentWidth, theme);
		addPanel(wirePickerLayout.lines);
	} else if (state.permission) {
		overlayLines.push(
			...renderPermission(
				state.permission,
				width,
				theme,
				state.permissionIndex,
				panelContentHeight,
			),
		);
	} else if (state.question) {
		addPanel(
			renderQuestion(state.question, panelContentWidth, theme, panelContentHeight),
			theme.system,
		);
	}
	const reserved =
		headerStripLines.length +
		footerLines.length +
		composerSpacerLines.length +
		welcomeFooterSpacerLines.length +
		attachmentLines.length +
		pttLines.length +
		turnRailLines.length +
		wirePresenceLines.length +
		menuLines.length +
		overlayLines.length;
	const hasLiveTools =
		!overlayOwnsInput &&
		!!state.toolOverlay &&
		state.toolOverlay.visible &&
		state.toolOverlay.entries.length > 0;
	const shellCommandRailLines = overlayOwnsInput
		? []
		: renderShellCommandRail(state.toolOverlay, width, theme, state.animationTimeMs ?? Date.now());
	const activityBarLines = hasLiveTools && shellCommandRailLines.length === 0
		? renderActivityBar(state.toolOverlay!, width, theme)
		: [];
	const liveOutputLines = state.toolOverlay?.entries.reduce((sum, entry) =>
		sum + (entry.output ? entry.output.split("\n").length : 0), 0) ?? 0;
	const desiredToolOverlayHeight = liveOutputLines >= 8 ? 14 : liveOutputLines >= 3 ? 10 : 6;
	const toolOverlayLines = hasLiveTools
		? renderToolOverlay(
				state.toolOverlay!,
				width,
				theme,
				Math.max(1, Math.min(desiredToolOverlayHeight, height - reserved - shellCommandRailLines.length - activityBarLines.length - 1)),
				state.animationTimeMs ?? Date.now(),
			)
		: [];
	const transcriptHeight = Math.max(
		0,
		height - reserved - shellCommandRailLines.length - activityBarLines.length - toolOverlayLines.length,
	);
	let manualScroll = Math.max(0, state.transcriptScroll ?? 0);
	const welcomeShown =
		!overlayOwnsInput &&
		state.menu === null &&
		state.recentSessions !== undefined &&
		manualScroll === 0 &&
		state.rows.every((row) => row.kind === "system");
	const welcomeLines = welcomeShown
		? theme.presentation === "eva"
			? renderEvaWelcome(
					width,
					theme,
					state.modelName,
					state.cwd,
					state.welcomeTip,
					state.animationTimeMs ?? 0,
				)
			: theme.presentation === "sailor"
				? renderSailorWelcome(
						width,
						theme,
						state.modelName,
						state.cwd,
						state.welcomeTip,
					)
				: theme.presentation === "pikachu"
					? renderPikachuWelcome(
							width,
							theme,
							state.modelName,
							state.cwd,
							state.welcomeTip,
							state.animationTimeMs ?? 0,
						)
					: theme.presentation === "ledger"
						? renderLedgerWelcome(
								state.recentSessions,
								width,
								theme,
								state.modelName,
								state.cwd,
								state.welcomeTip,
							)
						: theme.presentation === "zen"
							? renderZenWelcome(
									state.recentSessions,
									width,
									theme,
									state.modelName,
									state.cwd,
									state.welcomeTip,
								)
							: theme.presentation === "studio"
								? renderStudioWelcome(
										state.recentSessions,
										width,
										theme,
										state.modelName,
										state.cwd,
										state.welcomeTip,
									)
								: renderWelcomeScreen(
						state.recentSessions,
						width,
						theme,
						state.modelName,
						state.cwd,
						state.welcomeTip,
						state.animationTimeMs ?? 0,
						transcriptHeight,
					)
		: [];
	const welcomeTopSpacerLines: string[] = [];
	const welcomeBottomSpacerLines =
		welcomeShown && state.rows.length <= 1 && welcomeLines.length < transcriptHeight
			? new Array(transcriptHeight - welcomeLines.length).fill("")
			: [];
	const wirePresenceSpacer =
		wirePresenceLines.length > 0 && welcomeLines.length > 0 ? [""] : [];
	const transcriptChunks: string[][] = [];
	const assistantSources = new Map<string[], string>();
	const transcriptChunkIsTool: boolean[] = [];
	const transcriptChunkGroupSize: number[] = [];
	const hoveredOutputRow = state.hoveredOutputRow ?? null;
	const transcriptRowGeometry: { id: string; start: number; height: number }[] = [];
	let trailingSpacerCount = 0;
	let transcriptLineCount = 0;
	const needsFullHeight = manualScroll > 0 || view.onLayout != null;
	let transcriptRowsLeft = needsFullHeight
		? Number.POSITIVE_INFINITY
		: transcriptHeight;
	const transcriptRows = welcomeShown
		? state.rows.filter(
				(row) => !(row.kind === "system" && row.content.startsWith(BOOT_BANNER_PREFIX)),
			)
		: state.rows;
	const sourceRows = pinnedPlanLines.length > 0 && pinnedPlanLines.length === fullPlanLines.length
		? transcriptRows.filter(row => row.id !== state.pinnedPlan?.id)
		: transcriptRows;
	view.transcriptCache?.beginFrame(sourceRows, width, theme, state.timestampStage);
	const resolvedLayout = view.onLayout && !welcomeShown && sourceRows.length > 0 && view.transcriptCache
		? view.transcriptCache.layoutTranscriptRows(
			sourceRows,
			Boolean(state.toolCollapseExplicit),
			(rows) => buildActivityStream(rows, { toolCollapseExplicit: state.toolCollapseExplicit }),
			measureAssistantRowHeightWithTimestamp,
			state.animationTimeMs ?? 0,
		)
		: undefined;
	const displayRows = resolvedLayout
		? (resolvedLayout.displayRows as TranscriptRow[])
		: buildActivityStream(sourceRows, { toolCollapseExplicit: state.toolCollapseExplicit });
	let fastLayout: {
		fullTranscriptLines: number;
		reportedMax: number;
		anchoredScroll: number | undefined;
		budget: number;
		windowStart: number;
		hiddenBefore: number;
		hiddenAfter: number;
	} | undefined;
	if (view.onLayout && !welcomeShown && displayRows.length > 0) {
		let rowStarts = resolvedLayout?.starts;
		let rowHeights = resolvedLayout?.heights;
		const geometryIds = resolvedLayout?.ids;
		let totalRowLines = resolvedLayout?.total ?? 0;
		const layoutTrailingSpacerCount = resolvedLayout?.trailingSpacerCount ?? 0;
		let supported = resolvedLayout !== undefined;

		if (!view.transcriptCache) {
			rowStarts = new Uint32Array(displayRows.length);
			rowHeights = new Uint32Array(displayRows.length);
			supported = true;
			for (let i = 0; i < displayRows.length; i++) {
				const row = displayRows[i]!;
				const measured = measureSimpleAssistantRowHeight(row, width, theme, state.timestampStage ?? 0);
				if (measured === undefined) { supported = false; break; }
				rowStarts[i] = totalRowLines;
				rowHeights[i] = measured;
				totalRowLines += measured;
			}
		}
		if (supported && rowStarts && rowHeights) {
			const prefixLines = welcomeTopSpacerLines.length + welcomeLines.length + welcomeBottomSpacerLines.length;
			const fullTranscriptLines = prefixLines + totalRowLines + layoutTrailingSpacerCount;
			const reportedMax = Math.max(0, fullTranscriptLines - (transcriptHeight - 1));
			let geometry: { id: string; start: number; height: number }[] | undefined;
			const getGeometry = () => {
				if (!geometry) {
					geometry = new Array(displayRows.length);
					for (let index = 0; index < displayRows.length; index++) {
						geometry[index] = {
							id: geometryIds?.[index] ?? displayRows[index]!.id,
							start: prefixLines + rowStarts[index]!,
							height: rowHeights[index]!,
						};
					}
				}
				return geometry;
			};
			const anchoredScrollValue = view.onLayout({
				maxScroll: reportedMax,
				get rows() { return getGeometry(); },
				contentBias: headerStripLines.length + wirePresenceLines.length + wirePresenceSpacer.length + 2,
				scrolledBannerRows: wirePresenceLines.length > 0 && wirePresenceSpacer.length === 0 ? 2 : 1,
			});
			const anchoredScroll = typeof anchoredScrollValue === "number" ? anchoredScrollValue : undefined;
			if (anchoredScroll !== undefined) {
				manualScroll = Math.max(0, Math.min(anchoredScroll, reportedMax));
			}
			const bannerNeedsGap = manualScroll > 0 && wirePresenceLines.length > 0 && wirePresenceSpacer.length === 0;
			const budget = Math.max(0, transcriptHeight - (manualScroll > 0 ? (bannerNeedsGap ? 2 : 1) : wirePresenceSpacer.length));
			const windowStart = manualScroll > 0
				? Math.max(0, fullTranscriptLines - Math.min(manualScroll, reportedMax) - budget)
				: Math.max(0, fullTranscriptLines - budget);
			const windowEnd = windowStart + budget;
			const firstLine = windowStart - prefixLines;
			const lastLine = windowEnd - prefixLines;
			let low = 0, high = displayRows.length;
			while (low < high) {
				const mid = (low + high) >>> 1;
				if (rowStarts[mid]! + rowHeights[mid]! <= firstLine) low = mid + 1;
				else high = mid;
			}
			const first = low;
			low = 0; high = displayRows.length;
			while (low < high) {
				const mid = (low + high) >>> 1;
				if (rowStarts[mid]! < lastLine) low = mid + 1;
				else high = mid;
			}
			for (let index = low - 1; index >= first; index--) {
				const rowStart = prefixLines + rowStarts[index]!;
				const rowHeight = rowHeights[index]!;
				const from = Math.max(0, windowStart - rowStart);
				const to = Math.min(rowHeight, windowEnd - rowStart);
				if (to <= from) continue;
				const row = displayRows[index]!;
				let lines = view.transcriptCache
					? view.transcriptCache.render(row, state.animationTimeMs)
					: renderTranscriptRow(row, width, theme, state.timestampStage, state.animationTimeMs, hoveredOutputRow);
				if (resolvedLayout?.sectionSpacers[index]) {
					lines = ["", ...lines];
				}
				const visible = lines.slice(from, to);
				transcriptChunks.push(visible);
				if (row.kind === "assistant") assistantSources.set(visible, row.content);
				transcriptChunkIsTool.push(row.kind === "tool");
				transcriptChunkGroupSize.push(row.group?.length ?? 0);
				transcriptLineCount += visible.length;
			}
			trailingSpacerCount = layoutTrailingSpacerCount;
			fastLayout = {
				fullTranscriptLines,
				reportedMax,
				anchoredScroll,
				budget,
				windowStart,
				hiddenBefore: Math.max(0, windowStart - prefixLines),
				hiddenAfter: Math.max(0, prefixLines + totalRowLines - windowEnd),
			};
			transcriptRowsLeft = 0;
		}
	}
	let turnToolCounts: Uint8Array | undefined;
	if (!fastLayout) {
		let turnToolCount = 0;
		for (let index = 0; index < displayRows.length; index++) {
			const row = displayRows[index]!;
			if (row.kind === "user") turnToolCount = 0;
			else if (row.kind === "tool") {
				turnToolCount = Math.min(3, turnToolCount + (row.group?.length ?? 1));
				turnToolCounts ??= new Uint8Array(displayRows.length);
			}
			if (turnToolCounts) turnToolCounts[index] = turnToolCount;
		}
	}
	for (let index = displayRows.length - 1; index >= 0 && transcriptRowsLeft > 0; index -= 1) {
		const row = displayRows[index]!;
		let lines = view.transcriptCache ? view.transcriptCache.render(row, state.animationTimeMs) : renderTranscriptRow(
			row,
			width,
			theme,
			state.timestampStage,
			state.animationTimeMs,
			hoveredOutputRow,
		);
		const isSectionStart =
			(row.kind === "assistant" || row.kind === "thinking") &&
			displayRows[index - 1]?.kind !== "assistant" &&
			displayRows[index - 1]?.kind !== "thinking";
		if (isSectionStart && (turnToolCounts?.[index] ?? 0) >= 3) {
			lines = ["", ...lines];
		}
		const visible = !Number.isFinite(transcriptRowsLeft) ? lines :
			lines.length > transcriptRowsLeft &&
			lines[0] &&
			/\d{1,2}:\d{2} (?:AM|PM)$/.test(
				lines[0].replace(/\x1b\[[0-9;]*m/g, "").trimEnd(),
			)
				? [lines[0], ...lines.slice(-(Math.max(0, transcriptRowsLeft - 1)))]
				: lines.slice(-transcriptRowsLeft);
		transcriptChunks.push(visible);
		if (row.kind === "assistant") assistantSources.set(visible, row.content);
		transcriptChunkIsTool.push(row.kind === "tool");
		transcriptChunkGroupSize.push(row.group?.length ?? 0);
		if (view.onLayout) transcriptRowGeometry.push({ id: row.id, start: 0, height: visible.length });
		transcriptLineCount += visible.length;
		transcriptRowsLeft -= visible.length;
		const nextRow = displayRows[index - 1];
		if (
			row.kind === "thinking" &&
			nextRow?.kind === "assistant" &&
			transcriptRowsLeft > 0
		) {
			trailingSpacerCount += 1;
			transcriptLineCount += 1;
			transcriptRowsLeft -= 1;
		}
	}
	view.transcriptCache?.endFrame();
	const orderedChunks = fastLayout
		? [
			welcomeTopSpacerLines,
			welcomeLines,
			welcomeBottomSpacerLines,
			new Array<string>(fastLayout.hiddenBefore),
			...transcriptChunks.reverse(),
			new Array<string>(fastLayout.hiddenAfter),
			new Array<string>(trailingSpacerCount).fill(""),
		]
		: [
			welcomeTopSpacerLines,
			welcomeLines,
			welcomeBottomSpacerLines,
			...transcriptChunks.reverse(),
			new Array<string>(trailingSpacerCount).fill(""),
		];
	const fullTranscriptLines = fastLayout?.fullTranscriptLines ??
		transcriptLineCount + welcomeTopSpacerLines.length + welcomeLines.length + welcomeBottomSpacerLines.length;
	const reportedMax = fastLayout?.reportedMax ?? Math.max(0, fullTranscriptLines - (transcriptHeight - 1));
	if (!fastLayout) {
		let rowStart = welcomeTopSpacerLines.length + welcomeLines.length + welcomeBottomSpacerLines.length;
		for (const row of transcriptRowGeometry.reverse()) {
			row.start = rowStart;
			rowStart += row.height;
		}
	}
	const anchoredScroll = fastLayout
		? fastLayout.anchoredScroll
		: view.onLayout?.({
			maxScroll: reportedMax,
			rows: transcriptRowGeometry,
			contentBias: headerStripLines.length + wirePresenceLines.length + wirePresenceSpacer.length + 2,
			scrolledBannerRows: wirePresenceLines.length > 0 && wirePresenceSpacer.length === 0 ? 2 : 1,
		});
	if (anchoredScroll !== undefined) {
		manualScroll = Math.max(0, Math.min(anchoredScroll, reportedMax));
	}
	const bannerNeedsGap = manualScroll > 0 && wirePresenceLines.length > 0 && wirePresenceSpacer.length === 0;
	const budget = fastLayout?.budget ??
		Math.max(0, transcriptHeight - (manualScroll > 0 ? (bannerNeedsGap ? 2 : 1) : wirePresenceSpacer.length));
	const windowStart = fastLayout?.windowStart ?? (manualScroll > 0
		? Math.max(0, fullTranscriptLines - Math.min(manualScroll, reportedMax) - budget)
		: welcomeShown && transcriptRows.length === 0 ? 0 : Math.max(0, fullTranscriptLines - budget));
	let transcript = sliceTranscriptLines(orderedChunks, windowStart, windowStart + budget);
	if (manualScroll > 0) {
		const unseen = state.unseenMessages ?? 0;
		const bannerText = unseen > 0
			? `${unseen} new message${unseen === 1 ? "" : "s"} (click) ↓`
			: "▼ you're viewing older history · click or press End to return";
		const bannerPad = Math.max(0, Math.floor((width - bannerText.length) / 2));
		transcript = [
			...transcript,
			...(bannerNeedsGap ? [""] : []),
			" ".repeat(bannerPad) + (unseen > 0 ? paintBold(bannerText, theme.question) : paint(bannerText, theme.system)),
		];
	}
	const kittyBlock = catMascotEnabled() ? renderKitty(state.animationTimeMs ?? 0, width, theme) : [];
	const idleKittyLines =
		kittyBlock.length > 0 &&
		!state.busy &&
		!overlayOwnsInput &&
		!welcomeShown &&
		transcript.length + kittyBlock.length <= transcriptHeight
			? ["", ...kittyBlock]
			: [];
	view.onIdleAnimation?.(idleKittyLines.length > 0);
	const frame = [
		...wirePresenceLines,
		...wirePresenceSpacer,
		...transcript,
		...shellCommandRailLines,
		...activityBarLines,
		...toolOverlayLines,
		...turnRailLines,
		...queuedLines,
		...(idleKittyLines.length > 0 ? idleKittyLines : composerSpacerLines),
		...welcomeFooterSpacerLines,
		...menuLines,
		...overlayLines,
		...attachmentLines,
		...pttLines,
		...footerLines,
	];
	const bodyHeight = Math.max(0, height - headerStripLines.length);
	let clipped = frame.length > bodyHeight ? frame.slice(-bodyHeight) : frame;
	const frameStart = frame.length - clipped.length;
	const topPad = headerStripLines.length + Math.max(0, bodyHeight - clipped.length);
	const bannerLines = manualScroll > 0 ? (bannerNeedsGap ? 2 : 1) : 0;
	const toolRowCount = transcriptChunkIsTool.length;
	const blockOfClipped: number[] = [];
	let chunkIndex = 0;
	let chunkEnd = orderedChunks[0]?.length ?? 0;
	let memberStart = -1;
	let memberChunk = -1;
	for (let i = 0; i < clipped.length; i++) {
		const t = i + frameStart - wirePresenceLines.length - wirePresenceSpacer.length;
		if (t < 0 || t >= transcript.length - bannerLines) {
			blockOfClipped.push(-1);
			continue;
		}
		const target = windowStart + t;
		while (chunkIndex < orderedChunks.length && chunkEnd <= target) {
			chunkIndex += 1;
			chunkEnd += orderedChunks[chunkIndex]?.length ?? 0;
		}
		const source = assistantSources.get(orderedChunks[chunkIndex]!);
		if (source) view.onAssistantLine?.(topPad + i + 1, source);
		const chunkOffset = fastLayout ? 4 : 3;
		const rowIndex = toolRowCount - 1 - (chunkIndex - chunkOffset);
		if (chunkIndex < chunkOffset || rowIndex < 0 || !transcriptChunkIsTool[rowIndex]) {
			blockOfClipped.push(-1);
			continue;
		}
		if (memberChunk !== chunkIndex) {
			memberChunk = chunkIndex;
			memberStart = -1;
		}
		if ((transcriptChunkGroupSize[rowIndex] ?? 0) > 1 && /^(?:[│▌] |\s*TOOL\s+|\s{10})? {2}[├└]─ /.test(clipped[i]!.replace(/\x1b\[[0-9;]*m/g, ""))) memberStart = i;
		blockOfClipped.push(chunkIndex * 100_000 + memberStart + 1);
	}
	blockOfClipped.forEach((block, i) => {
		toolHoverBlockByScreenRow[i + 1 + topPad] = block;
	});
	const hoveredBlock = hoveredOutputRow !== null ? blockOfClipped[hoveredOutputRow - 1 - topPad] : undefined;
	if (hoveredBlock !== undefined && hoveredBlock >= 0) {
		const band = colorToAnsi(theme.userBg, true);
		const wholeChunk = hoveredBlock % 100_000 === 0;
		const chunkOf = (block: number) => Math.floor(block / 100_000);
		for (let i = 0; i < clipped.length; i++) {
			const block = blockOfClipped[i]!;
			if (block < 0 || (wholeChunk ? chunkOf(block) !== chunkOf(hoveredBlock) : block !== hoveredBlock)) continue;
			const line = clipped[i]!;
			const pad = " ".repeat(Math.max(0, width - ansiVisibleWidth(line)));
			clipped[i] = `${band}${line.split(RESET).join(`${RESET}${band}`)}${pad}${RESET}`;
		}
	}
	if (wireDockWide) {
		const transcriptStart = wirePresenceLines.length;
		clipped = composeRightWireDock(
			clipped,
			wireDock,
			width,
			frameStart,
			transcriptStart,
			transcriptStart + transcript.length,
		);
	}
	const screen: string[] = [
		...headerStripLines,
		...new Array(Math.max(0, bodyHeight - clipped.length)).fill(""),
		...clipped,
	];
	if (welcomeShown && !wireDockWide && theme.presentation !== "ledger" && theme.presentation !== "zen" && theme.presentation !== "studio") {
		const canvasStart = wirePresenceLines.length > 0
			? topPad + Math.max(0, wirePresenceLines.length + wirePresenceSpacer.length - frameStart)
			: 0;
		const canvasEnd = Math.max(canvasStart, Math.min(screen.length, height - footerLines.length - pttLines.length - attachmentLines.length));
		const canvas = sparkleLines(screen.slice(canvasStart, canvasEnd), width, state.animationTimeMs ?? 0, WELCOME_SPARKLE, theme.screenBg ?? "rgb(0,0,0)");
		screen.splice(canvasStart, canvas.length, ...canvas);
	}
	const screenPad = topPad;
	const transcriptBase = wirePresenceLines.length + wirePresenceSpacer.length;
	const bannerRows = manualScroll > 0 ? (bannerNeedsGap ? 2 : 1) : 0;
	const firstTranscriptRow = screenPad + Math.max(transcriptBase + bannerRows, frameStart) - frameStart + 1;
	const lastTranscriptRow = screenPad + (transcriptBase + transcript.length - 1) - frameStart + 1;
	const transcriptScreenRows = lastTranscriptRow >= firstTranscriptRow ? { first: firstTranscriptRow, last: lastTranscriptRow } : null;
	view.onTranscriptRows?.(transcriptScreenRows);
	let wireHitMap: WireHitMap | null = null;
	if (wireDockLayout) {
		const dockWidth = Math.min(WIRE_DOCK_WIDTH, Math.max(4, width - 4));
		const leftWidth = Math.max(0, width - dockWidth - 1);
		const transcriptStart = wirePresenceLines.length;
		const transcriptEnd = transcriptStart + transcript.length;
		const composeStart = Math.max(frameStart, transcriptStart);
		if (leftWidth > 0 && composeStart < transcriptEnd) {
			wireHitMap = {
				leftCol: leftWidth + 2,
				rightCol: width,
				closeRow: topPad + (composeStart - frameStart) + 1,
				kind: "dock",
				rows: wireDockLayout.peerRows
					.filter((r) => composeStart + r.offset < transcriptEnd)
					.map((r) => ({
						row: topPad + (composeStart + r.offset - frameStart) + 1,
						id: r.id,
						hostname: r.hostname,
						target: r.target,
					})),
			};
		}
	} else if (wirePickerLayout && overlayLines.length > 0) {
		const overlayFrameStart =
			frame.length - footerLines.length - pttLines.length - attachmentLines.length - overlayLines.length;
		const toScreenRow = (offset: number): number | null => {
			if (offset >= panelContentHeight) return null;
			const f = overlayFrameStart + 2 + offset;
			if (f < frameStart || f >= frameStart + clipped.length) return null;
			return topPad + (f - frameStart) + 1;
		};
		wireHitMap = {
			leftCol: 2,
			rightCol: Math.max(2, width - 1),
			closeRow: toScreenRow(0) ?? 0,
			kind: "picker",
			rows: wirePickerLayout.peerRows.flatMap((r) => {
				const row = toScreenRow(r.offset);
				return row === null ? [] : [{ row, id: r.id, hostname: r.hostname, target: r.target }];
			}),
		};
	}
	view.onWireHitMap?.(wireHitMap);
	const paintedScreen = theme.screenBg ? paintScreenCanvas(screen, width, theme.screenBg) : screen;
	const span = state.selectionSpan && transcriptScreenRows
		? clampSelectionRows(state.selectionSpan, transcriptScreenRows.first, transcriptScreenRows.last)
		: state.selectionSpan;
	return span ? paintedScreen.map((line, index) => highlightSelection(line, index + 1, span)) : paintedScreen;
}
