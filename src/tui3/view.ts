import { buildActivityStream } from "../tui2/activity-model.ts";
import { renderCronPanel, renderTui3ScheduleStrip } from "../tui2/cron-panel.ts";
import { clampSelectionRows, highlightSelection } from "../tui2/mouse-selection.ts";
import { sliceTranscriptLines } from "../tui2/transcript-layout.ts";
import {
	LOGO_LINES,
	renderAnswerOverlay,
	renderBtwOverlay,
	renderEffortPicker,
	renderGoalStatus,
	renderHelpPanel,
	renderModelPanel,
	renderModelPicker,
	renderPttIndicator,
	renderReverseSearch,
	renderSkillPicker,
	renderSwarmInspectorPanel,
	renderVerdict,
	renderWireInbox,
} from "../tui2/view.ts";
import { buildWirePickerLayout, type WirePickerLayout } from "../tui2/view-panels.ts";
import type {
	SessionPickerHitMap,
	SessionTabsHitMap,
	Viewport,
	ViewState,
	WireHitMap,
} from "../tui2/view-state.ts";
import { WIRE_DOCK_MIN_TERMINAL_WIDTH, wireMessageColors } from "../tui2/view-wire-dock.ts";
import {
	bgSgr,
	fitWidth,
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	RESET,
	recolorCardHoverRow,
} from "./ansi-compose.ts";
import { renderTui3DiffViewer } from "./diff-engine.ts";
import { insightsPanelTabHitMap, renderTui3InsightsPanel } from "./insights-panel.ts";
import {
	renderTui3ActivityBar,
	renderTui3Permission,
	renderTui3Question,
	renderTui3SessionConflict,
	renderTui3ShellCommandRail,
	renderTui3ToolOverlay,
} from "./overlays.ts";
import {
	renderTui3SessionPanel,
	renderTui3SessionPickerWithLayout,
	type SessionPickerLayout,
} from "./session-picker.ts";
import {
	composeTui3RightWireDock,
	renderTui3AttachmentBar,
	renderTui3AutocompleteMenu,
	renderTui3ClosedSummary,
	renderTui3Composer,
	renderTui3Footer,
	renderTui3LiveRail,
	renderTui3PromptHint,
	renderTui3SessionHeader,
	renderTui3SessionTabs,
	renderTui3ThemePicker,
	renderTui3Welcome,
	renderTui3WireDock,
	renderTui3WirePresenceBadge,
	tui3WireDockWidth,
} from "./shell.ts";
import { getTui3Theme } from "./theme.ts";
import { renderTui3FleetGroup } from "./tool-cards.ts";
import { needsSpacingBeforeRow, renderTui3Row, Tui3TranscriptCache } from "./transcript.ts";

const BOOT_BANNER_PREFIX = `${LOGO_LINES.join("\n")}\n`;

let tui3HoverBlockByScreenRow: number[] = [];

/** Screen-row lookup for hover bands on TUI3 tool/user cards. */
export function tui3ToolHoverBlockAtScreenRow(screenRow: number): number | null {
	const block = tui3HoverBlockByScreenRow[screenRow];
	return block !== undefined && block >= 0 ? block : null;
}

const sessionRowCaches = new WeakMap<object, Tui3TranscriptCache>();
const fallbackRowCache = new Tui3TranscriptCache();

function resolveRowCache(view: Viewport): Tui3TranscriptCache {
	if (!view.transcriptCache) return fallbackRowCache;
	let cache = sessionRowCaches.get(view.transcriptCache);
	if (!cache) {
		cache = new Tui3TranscriptCache();
		sessionRowCaches.set(view.transcriptCache, cache);
	}
	return cache;
}

export function renderTui3View(state: ViewState, view: Viewport): string[] {
	const width = Math.max(20, Math.floor(view.width));
	const height = Math.max(6, Math.floor(view.height));
	const theme = getTui3Theme(state.themeName ?? view.theme.name);
	const legacyTheme = theme.legacyTheme;
	const animationTimeMs = state.animationTimeMs ?? 0;
	tui3HoverBlockByScreenRow = [];

	// Dedicated full-screen views
	if (state.diffViewer) {
		view.onInsightsPanelHitMap?.(null);
		view.onSessionPickerHitMap?.(null);
		return renderTui3DiffViewer(state.diffViewer, width, height, theme).slice(0, height);
	}
	if (state.sessionPanel) {
		view.onInsightsPanelHitMap?.(null);
		view.onSessionPickerHitMap?.(null);
		return renderTui3SessionPanel(state.sessionPanel, width, height, theme);
	}
	if (state.swarmInspector) {
		view.onInsightsPanelHitMap?.(null);
		view.onSessionPickerHitMap?.(null);
		return renderSwarmInspectorPanel(state.swarmInspector, width, height, legacyTheme)
			.slice(0, height)
			.map((l) => paintSurfaceBand(l, width, theme.canvasBg));
	}
	if (state.insightsPanel) {
		view.onInsightsPanelHitMap?.(insightsPanelTabHitMap(state.insightsPanel, width, height));
		view.onSessionPickerHitMap?.(null);
		return renderTui3InsightsPanel(state.insightsPanel, width, height, theme);
	}
	view.onInsightsPanelHitMap?.(null);

	const overlayOwnsInput = Boolean(
		state.question ||
			state.permission ||
			state.modelPicker ||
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

	const footerLines = renderTui3Footer(state, width, theme);
	const composerLines = overlayOwnsInput
		? []
		: renderTui3Composer({
				input: state.input,
				cursor: state.cursor,
				width,
				theme,
				chips: state.chips,
				permissionMode: state.permissionMode,
				selection: state.selection,
				isUltra: state.isUltra,
				busy: state.busy,
				animationTimeMs,
				composerTarget: state.composerTarget,
				modelName: state.modelName,
				effort: state.effort,
				contextTokens: state.contextTokens,
				contextLimit: state.contextLimit,
				sessionDiff: state.sessionDiff,
			});
	const exitHintLines = state.exitHint
		? [paintSurfaceBand(`  ${paintFgBold("Press Ctrl+C again to exit", theme.accentWarning)}`, width, theme.canvasBg)]
		: [];
	const attachmentLines = overlayOwnsInput
		? []
		: renderTui3AttachmentBar(state.attachments ?? [], width, theme);
	const pttLines = overlayOwnsInput
		? []
		: renderPttIndicator(state.pttActive ?? false, width, legacyTheme, state.pttTranscribing, state.voiceInputEnabled)
			.map((l) => paintSurfaceBand(l, width, theme.canvasBg));
	const goalLines = renderGoalStatus(state.goal, width, legacyTheme)
		.map((l) => paintSurfaceBand(l, width, theme.panelBg));
	const scheduleStripLines = overlayOwnsInput
		? []
		: renderTui3ScheduleStrip(state.activeSchedules, width, theme, state.scheduleGlyphBlink);

	const compactRunning = state.rows.some(
		(row) => row.kind === "tool" && row.name === "Compact" && row.status === "live",
	);
	const liveRailLines =
		overlayOwnsInput || compactRunning || !state.busy
			? []
			: renderTui3LiveRail(state, width, theme);
	const promptHintLines =
		overlayOwnsInput || compactRunning || state.busy
			? []
			: renderTui3PromptHint(width, theme, state.rotatingTip);
	const closedSummaryLines = state.busy
		? []
		: renderTui3ClosedSummary(null, state.turnSummary, width, theme, state.modelName);
	const verdictLines = renderVerdict(state.completionVerdict, width, legacyTheme)
		.map((l) => paintSurfaceBand(l, width, theme.canvasBg));

	const fleetAll: string[] = [];
	for (const g of state.fleetGroups ?? []) {
		fleetAll.push(...renderTui3FleetGroup(g, width, theme, state.fleetFocus, animationTimeMs));
	}
	const fleetTrayCap = Math.max(6, Math.floor(height / 3));
	const fleetLines = overlayOwnsInput
		? []
		: (state.fleetFocus !== null && state.fleetFocus !== undefined) || fleetAll.length <= fleetTrayCap
			? fleetAll
			: [
					...fleetAll.slice(0, fleetTrayCap - 1),
					paintSurfaceBand(paintFg(`  … ${fleetAll.length - fleetTrayCap + 1} more workflow lines`, theme.textMuted), width, theme.panelBg),
				];

	const wireAgents = state.wireAgents ?? [];
	const wireDockWide = Boolean(
		state.wireDockOpen && width >= WIRE_DOCK_MIN_TERMINAL_WIDTH && !overlayOwnsInput,
	);
	const wirePresenceLines = wireDockWide
		? []
		: renderTui3WirePresenceBadge(
				wireAgents,
				width,
				theme,
				state.wireDockOpen ? "Alt+P widen" : "Alt+P open",
				Boolean(state.hoveredWireTrigger),
			);
	const menuLines = state.menu ? renderTui3AutocompleteMenu(state.menu, width, theme) : [];

	let manualScroll = Math.max(0, state.transcriptScroll ?? 0);
	const welcomeShown =
		!overlayOwnsInput &&
		state.menu === null &&
		state.recentSessions !== undefined &&
		manualScroll === 0 &&
		state.rows.every((row) => row.kind === "system");
	const showSessionTabs =
		!overlayOwnsInput &&
		height >= footerLines.length + 7 &&
		width >= 36 &&
		(state.sessionTabs?.length ?? 0) > 0;
	const showSessionHeader =
		!showSessionTabs && manualScroll > 0 && !welcomeShown && !overlayOwnsInput && height >= footerLines.length + 7;
	const headerHeight = showSessionTabs || showSessionHeader ? 1 : 0;
	const closedSummarySpacerLines =
		!overlayOwnsInput && !welcomeShown && closedSummaryLines.length > 0 && height >= 10
			? [paintSurfaceBand("", width, theme.canvasBg)]
			: [];
	const composerSpacerLines =
		!overlayOwnsInput && !welcomeShown && height >= 7
			? [paintSurfaceBand("", width, theme.canvasBg)]
			: [];
	const liveRailSpacerLines =
		!overlayOwnsInput && liveRailLines.length > 0 && height >= 10
			? [paintSurfaceBand("", width, theme.canvasBg)]
			: [];
	const composerBottomSpacer =
		!overlayOwnsInput && height >= 14
			? [paintSurfaceBand("", width, theme.canvasBg)]
			: [];
	const pinnedPlanLines = state.pinnedPlan?.planItems?.length
		? renderTui3Row(state.pinnedPlan, width, theme, state.timestampStage ?? 0, animationTimeMs, false)
		: [];

	const nonOverlayReserved =
		headerHeight +
		composerLines.length +
		closedSummarySpacerLines.length +
		composerSpacerLines.length +
		liveRailSpacerLines.length +
		composerBottomSpacer.length +
		pinnedPlanLines.length +
		fleetLines.length +
		exitHintLines.length +
		goalLines.length +
		scheduleStripLines.length +
		footerLines.length +
		attachmentLines.length +
		pttLines.length +
		liveRailLines.length +
		promptHintLines.length +
		closedSummaryLines.length +
		verdictLines.length +
		wirePresenceLines.length +
		menuLines.length;

	const panelW = Math.max(4, width - 8);
	const panelH = Math.max(1, height - nonOverlayReserved - 3);
	const overlayLines: string[] = [];
	let wirePickerLayout: WirePickerLayout | null = null;
	let sessionPickerLayout: SessionPickerLayout | null = null;
	const pushOverlay = (lines: string[], railColor = theme.hairline): void => {
		const rail = { char: "▎", fg: railColor, padLeft: 2 };
		overlayLines.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
		for (const l of lines.slice(0, panelH)) {
			overlayLines.push(paintCardRow(l, width, theme.canvasBg, theme.panelBg, 2, rail));
		}
		overlayLines.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
	};

	if (state.question) {
		overlayLines.push(...renderTui3Question(state.question, width, theme, panelH + 2));
	} else if (state.permission) {
		overlayLines.push(
			...renderTui3Permission(state.permission, width, theme, state.permissionIndex ?? 0, panelH + 2),
		);
	} else if (state.modelPicker) {
		pushOverlay(renderModelPicker(state.modelPicker, panelW, legacyTheme, panelH), theme.accentPrimary);
	} else if (state.modelPanel) {
		pushOverlay(renderModelPanel(state.modelPanel, panelW, legacyTheme, panelH), theme.accentPrimary);
	} else if (state.effortPicker) {
		pushOverlay(renderEffortPicker(state.effortPicker, panelW, legacyTheme, animationTimeMs), theme.accentThinking);
	} else if (state.skillPicker) {
		pushOverlay(renderSkillPicker(state.skillPicker, panelW, legacyTheme, panelH), theme.accentSecondary);
	} else if (state.themePicker) {
		pushOverlay(renderTui3ThemePicker(state.themePicker, panelW, theme), theme.accentPrimary);
	} else if (state.helpPanel) {
		pushOverlay(renderHelpPanel(state.helpPanel, panelW, panelH, legacyTheme), theme.accentSecondary);
	} else if (state.cronPanel) {
		pushOverlay(renderCronPanel(state.cronPanel, panelW, panelH, legacyTheme), theme.accentSecondary);
	} else if (state.sessionConflict) {
		overlayLines.push(
			...renderTui3SessionConflict(state.sessionConflict, width, theme, panelH + 2),
		);
	} else if (state.sessionPicker) {
		sessionPickerLayout = renderTui3SessionPickerWithLayout(state.sessionPicker, width, theme, panelH + 2);
		overlayLines.push(...sessionPickerLayout.lines);
	} else if (state.wirePicker) {
		wirePickerLayout = buildWirePickerLayout(state.wirePicker, panelW, legacyTheme);
		pushOverlay(wirePickerLayout.lines, theme.accentSuccess);
	} else if (state.wireInbox) {
		pushOverlay(
			renderWireInbox(state.wireInbox, panelW, panelH, legacyTheme),
			wireMessageColors(theme.mode).accent,
		);
	} else if (state.btwOverlay) {
		pushOverlay(renderBtwOverlay(state.btwOverlay, panelW, panelH, legacyTheme), theme.accentThinking);
	} else if (state.answerOverlay) {
		pushOverlay(renderAnswerOverlay(state.answerOverlay, panelW, panelH, legacyTheme), theme.accentPrimary);
	} else if (state.reverseSearch) {
		pushOverlay(renderReverseSearch(state.reverseSearch, panelW, legacyTheme), theme.accentSecondary);
	}

	const hasLiveTools =
		!overlayOwnsInput &&
		Boolean(state.toolOverlay && state.toolOverlay.visible && state.toolOverlay.entries.length > 0);
	const shellCommandRailLines = overlayOwnsInput
		? []
		: renderTui3ShellCommandRail(state.toolOverlay, width, theme, state.animationTimeMs ?? Date.now());
	const activityBarLines =
		hasLiveTools && shellCommandRailLines.length === 0
			? renderTui3ActivityBar(state.toolOverlay!, width, theme)
			: [];
	const liveOutputCount = state.toolOverlay?.entries.reduce((sum, e) => sum + (e.output ? e.output.split("\n").length : 0), 0) ?? 0;
	const desiredToolOverlayH = liveOutputCount >= 8 ? 14 : liveOutputCount >= 3 ? 10 : 6;
	const availBeforeTools = Math.max(
		0,
		height - nonOverlayReserved - overlayLines.length - shellCommandRailLines.length - activityBarLines.length - 1,
	);
	const toolOverlayLines = hasLiveTools
		? renderTui3ToolOverlay(state.toolOverlay!, width, theme, Math.max(1, Math.min(desiredToolOverlayH, availBeforeTools)), state.animationTimeMs ?? Date.now())
		: [];

	const transcriptHeight = Math.max(
		0,
		height - nonOverlayReserved - overlayLines.length - shellCommandRailLines.length - activityBarLines.length - toolOverlayLines.length,
	);

	const welcomeLines = welcomeShown
		? renderTui3Welcome(state.recentSessions, width, theme, state.modelName, state.cwd, state.welcomeTip, transcriptHeight, animationTimeMs)
		: [];
	const welcomeSpacer =
		welcomeShown && state.rows.length <= 1 && welcomeLines.length < transcriptHeight
			? new Array<string>(transcriptHeight - welcomeLines.length).fill(paintSurfaceBand("", width, theme.canvasBg))
			: [];

	// Always keep the legacy ASCII block-text boot banner out of TUI3 transcripts;
	// TUI3 uses the sumi-e Braille logo mark on the welcome canvas instead.
	const transcriptRows = state.rows.filter(
		(row) => !(row.kind === "system" && row.content.startsWith(BOOT_BANNER_PREFIX)),
	);
	const displayRows = buildActivityStream(
		state.pinnedPlan?.planItems?.length
			? transcriptRows.filter((r) => r.id !== state.pinnedPlan?.id)
			: transcriptRows,
		{ toolCollapseExplicit: state.toolCollapseExplicit, includeThinking: true },
	);

	const rowCache = resolveRowCache(view);
	const timestampStage = state.timestampStage ?? 0;
	const hoveredRow = state.hoveredOutputRow ?? null;
	const needsFullHeight = manualScroll > 0 || view.onLayout != null;
	const useIncrementalLayout = needsFullHeight && !welcomeShown && displayRows.length > 0;

	let orderedChunks: string[][] = [];
	let fullTranscriptLines = 0;
	let reportedMax = 0;
	let budget = 0;
	let windowStart = 0;
	let transcript: string[] = [];

	// Fast metadata for visible rows (used for hover tracking & assistant line callbacks).
	const visibleRowsMeta: Array<{
		rowIdx: number;
		row: (typeof displayRows)[number];
		rawLines: string[];
		rowAbsStart: number;
		spaced: boolean;
		sliceFrom: number;
		sliceTo: number;
	}> = [];
	const revHoverKind: Array<"tool" | "thinking" | "user" | "assistant" | null> = [];
	const revGroupSize: number[] = [];
	const revHasSpacer: boolean[] = [];
	const assistantRows = new Map<string[], { content: string; lines: string[] }>();

	if (useIncrementalLayout) {
		const layout = rowCache.layout(displayRows, width, theme, timestampStage, animationTimeMs);
		const prefixLines = welcomeLines.length + welcomeSpacer.length;
		fullTranscriptLines = prefixLines + layout.total;
		reportedMax = Math.max(0, fullTranscriptLines - Math.max(1, transcriptHeight - 1));

		let lazyGeometry: { id: string; start: number; height: number }[] | undefined;
		const getRows = () => {
			if (!lazyGeometry) {
				lazyGeometry = new Array(displayRows.length);
				for (let i = 0; i < displayRows.length; i += 1) {
					lazyGeometry[i] = {
						id: layout.ids[i]!,
						start: prefixLines + layout.starts[i]!,
						height: layout.heights[i]!,
					};
				}
			}
			return lazyGeometry;
		};

		let cachedContentPlainLines: string[] | null = null;
		const getContentPlainLines = (): readonly string[] => {
			if (cachedContentPlainLines) return cachedContentPlainLines;
			const plain: string[] = [];
			for (const line of welcomeLines) plain.push(line.replace(/\x1b\[[0-9;:]*m/g, ""));
			for (const line of welcomeSpacer) plain.push(line.replace(/\x1b\[[0-9;:]*m/g, ""));
			for (let i = 0; i < displayRows.length; i += 1) {
				if (layout.spaced[i]) plain.push("");
				const lines = rowCache.render(displayRows[i]!, width, theme, timestampStage, animationTimeMs, false);
				for (const line of lines) plain.push(line.replace(/\x1b\[[0-9;:]*m/g, ""));
			}
			cachedContentPlainLines = plain;
			return plain;
		};

		const anchoredScroll = view.onLayout?.({
			maxScroll: reportedMax,
			get rows() {
				return getRows();
			},
			contentBias: headerHeight + wirePresenceLines.length + 2,
			scrolledBannerRows: 1,
			getContentPlainLines,
		});
		if (anchoredScroll !== undefined) {
			manualScroll = Math.max(0, Math.min(anchoredScroll, reportedMax));
		}

		budget = Math.max(0, transcriptHeight - (manualScroll > 0 ? 1 : 0));
		windowStart =
			manualScroll > 0
				? Math.max(0, fullTranscriptLines - Math.min(manualScroll, reportedMax) - budget)
				: Math.max(0, fullTranscriptLines - budget);
		const windowEnd = windowStart + budget;

		if (windowStart < prefixLines) {
			transcript.push(...sliceTranscriptLines([welcomeLines, welcomeSpacer], windowStart, Math.min(windowEnd, prefixLines)));
		}

		const firstLine = Math.max(0, windowStart - prefixLines);
		const lastLine = Math.max(0, windowEnd - prefixLines);
		if (lastLine > firstLine) {
			let lo = 0;
			let hi = displayRows.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (layout.starts[mid]! + layout.heights[mid]! <= firstLine) lo = mid + 1;
				else hi = mid;
			}
			const firstIdx = lo;
			lo = firstIdx;
			hi = displayRows.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (layout.starts[mid]! < lastLine) lo = mid + 1;
				else hi = mid;
			}
			const lastIdx = lo;

			let spacerLine: string | undefined;
			for (let idx = firstIdx; idx < lastIdx; idx += 1) {
				const row = displayRows[idx]!;
				const rowAbsStart = prefixLines + layout.starts[idx]!;
				const rowH = layout.heights[idx]!;
				const from = Math.max(0, windowStart - rowAbsStart);
				const to = Math.min(rowH, windowEnd - rowAbsStart);
				if (to <= from) continue;
				const rawLines = rowCache.render(row, width, theme, timestampStage, animationTimeMs, false);
				const spaced = layout.spaced[idx] === 1;
				if (spaced) {
					if (from === 0) {
						spacerLine ??= paintSurfaceBand("", width, theme.canvasBg);
						transcript.push(spacerLine);
					}
					const lineStart = Math.max(0, from - 1);
					const lineEnd = to - 1;
					for (let k = lineStart; k < lineEnd; k += 1) {
						transcript.push(rawLines[k]!);
					}
				} else {
					for (let k = from; k < to; k += 1) {
						transcript.push(rawLines[k]!);
					}
				}
				visibleRowsMeta.push({
					rowIdx: idx,
					row,
					rawLines,
					rowAbsStart,
					spaced,
					sliceFrom: from,
					sliceTo: to,
				});
			}
		}
	} else {
		rowCache.beginFrame();
		let rowsLeft = needsFullHeight ? Number.POSITIVE_INFINITY : transcriptHeight;
		const chunks: string[][] = [];
		const chunkHoverKind: Array<"tool" | "thinking" | "user" | "assistant" | null> = [];
		const chunkGroupSize: number[] = [];
		const chunkHasSpacer: boolean[] = [];
		const geometry: { id: string; start: number; height: number }[] = [];
		let totalLines = 0;
		let spacerLine: string | undefined;

		for (let idx = displayRows.length - 1; idx >= 0 && rowsLeft > 0; idx -= 1) {
			const row = displayRows[idx]!;
			const prev = idx > 0 ? displayRows[idx - 1] : undefined;
			let lines = rowCache.render(row, width, theme, timestampStage, animationTimeMs, false);
			const spaced = needsSpacingBeforeRow(prev, row);
			if (spaced) {
				spacerLine ??= paintSurfaceBand("", width, theme.canvasBg);
				lines = [spacerLine, ...lines];
			}
			const visible = !Number.isFinite(rowsLeft) ? lines : lines.slice(-rowsLeft);
			chunks.push(visible);
			if (row.kind === "assistant") assistantRows.set(visible, { content: row.content, lines });
			chunkHoverKind.push(
				row.kind === "tool"
					? "tool"
					: row.kind === "thinking"
						? "thinking"
						: row.kind === "user"
							? "user"
							: row.kind === "assistant"
								? "assistant"
								: null,
			);
			chunkGroupSize.push(row.group?.length ?? 0);
			chunkHasSpacer.push(spaced);
			if (view.onLayout) geometry.push({ id: row.id, start: 0, height: visible.length });
			totalLines += visible.length;
			rowsLeft -= visible.length;
		}
		rowCache.endFrame();

		orderedChunks = [welcomeLines, welcomeSpacer, ...chunks.reverse()];
		fullTranscriptLines = totalLines + welcomeLines.length + welcomeSpacer.length;
		reportedMax = Math.max(0, fullTranscriptLines - Math.max(1, transcriptHeight - 1));

		let rowOffset = welcomeLines.length + welcomeSpacer.length;
		for (const g of geometry.reverse()) {
			g.start = rowOffset;
			rowOffset += g.height;
		}

		let cachedContentPlainLines: string[] | null = null;
		const getContentPlainLines = (): readonly string[] => {
			if (cachedContentPlainLines) return cachedContentPlainLines;
			const plain: string[] = [];
			for (const chunk of orderedChunks) {
				for (const line of chunk) {
					plain.push(line.replace(/\x1b\[[0-9;:]*m/g, ""));
				}
			}
			cachedContentPlainLines = plain;
			return plain;
		};

		const anchoredScroll = view.onLayout?.({
			maxScroll: reportedMax,
			rows: geometry,
			contentBias: headerHeight + wirePresenceLines.length + 2,
			scrolledBannerRows: 1,
			getContentPlainLines,
		});
		if (anchoredScroll !== undefined) {
			manualScroll = Math.max(0, Math.min(anchoredScroll, reportedMax));
		}

		budget = Math.max(0, transcriptHeight - (manualScroll > 0 ? 1 : 0));
		windowStart =
			manualScroll > 0
				? Math.max(0, fullTranscriptLines - Math.min(manualScroll, reportedMax) - budget)
				: welcomeShown && transcriptRows.length === 0
					? 0
					: Math.max(0, fullTranscriptLines - budget);

		transcript = sliceTranscriptLines(orderedChunks, windowStart, windowStart + budget);
		revHoverKind.push(...chunkHoverKind.reverse());
		revGroupSize.push(...chunkGroupSize.reverse());
		revHasSpacer.push(...chunkHasSpacer.reverse());
	}

	if (manualScroll > 0) {
		const unseen = state.unseenMessages ?? 0;
		const banner = unseen > 0
			? `${unseen} new message${unseen === 1 ? "" : "s"} (click) ↓`
			: "▼ older history · (click) or End for latest";
		const pad = Math.max(0, Math.floor((width - banner.length) / 2));
		const styledBanner = unseen > 0 ? paintFgBold(banner, theme.accentSecondary) : paintFg(banner, theme.textMuted);
		transcript = [...transcript, paintSurfaceBand(`${" ".repeat(pad)}${styledBanner}`, width, theme.panelBg)];
	}

	view.onIdleAnimation?.(false);

	const scrollPct =
		reportedMax > 0 && manualScroll > 0
			? Math.max(1, Math.min(99, Math.round((1 - Math.min(manualScroll, reportedMax) / reportedMax) * 100)))
			: undefined;
	let sessionTabsHitMap: SessionTabsHitMap | null = null;
	let headerStripLines: string[] = [];
	if (showSessionTabs && state.sessionTabs) {
		const renderedTabs = renderTui3SessionTabs(state.sessionTabs, {
			width,
			theme,
			busy: state.busy,
			hoveredId: state.hoveredSessionTabId ?? null,
			scrollPct,
		});
		if (renderedTabs) {
			headerStripLines = [renderedTabs.line];
			sessionTabsHitMap = renderedTabs.hitMap;
		}
	} else if (showSessionHeader) {
		headerStripLines = renderTui3SessionHeader(state, width, theme, scrollPct);
	}
	view.onSessionTabsHitMap?.(sessionTabsHitMap);

	const frame = [
		...wirePresenceLines,
		...transcript,
		...shellCommandRailLines,
		...activityBarLines,
		...toolOverlayLines,
		...closedSummarySpacerLines,
		...closedSummaryLines,
		...verdictLines,
		...composerSpacerLines,
		...liveRailLines,
		...liveRailSpacerLines,
		...menuLines,
		...overlayLines,
		...attachmentLines,
		...pttLines,
		...fleetLines,
		...pinnedPlanLines,
		...composerLines,
		...composerBottomSpacer,
		...promptHintLines,
		...exitHintLines,
		...goalLines,
		...scheduleStripLines,
		...footerLines,
	];

	const bodyHeight = Math.max(0, height - headerStripLines.length);
	const clipped = frame.length > bodyHeight ? frame.slice(-bodyHeight) : frame;
	const frameStart = frame.length - clipped.length;
	const topPad = headerStripLines.length + Math.max(0, bodyHeight - clipped.length);

	// Precise per-block hover tracking: highlight ONLY the hovered card/inline row.
	const bannerRows = manualScroll > 0 ? 1 : 0;
	const blockOfClipped: number[] = [];
	const blockIsSpacerRow: boolean[] = [];

	if (useIncrementalLayout) {
		let metaIdx = 0;
		let memberStart = -1;
		let memberChunk = -1;

		for (let i = 0; i < clipped.length; i += 1) {
			const t = i + frameStart - wirePresenceLines.length;
			if (t < 0 || t >= transcript.length - bannerRows) {
				blockOfClipped.push(-1);
				blockIsSpacerRow.push(false);
				continue;
			}
			const target = windowStart + t;
			while (
				metaIdx < visibleRowsMeta.length &&
				visibleRowsMeta[metaIdx]!.rowAbsStart + visibleRowsMeta[metaIdx]!.sliceTo <= target
			) {
				metaIdx += 1;
			}
			const meta = visibleRowsMeta[metaIdx];
			if (!meta || target < meta.rowAbsStart + meta.sliceFrom) {
				blockOfClipped.push(-1);
				blockIsSpacerRow.push(false);
				continue;
			}
			const chunkIndex = meta.rowIdx + 2;
			const row = meta.row;
			const kind =
				row.kind === "tool"
					? "tool"
					: row.kind === "thinking"
						? "thinking"
						: row.kind === "user"
							? "user"
							: row.kind === "assistant"
								? "assistant"
								: null;
			if (kind === "assistant" && view.onAssistantLine) {
				const rawIdx = meta.spaced ? target - meta.rowAbsStart - 1 : target - meta.rowAbsStart;
				if (rawIdx >= 0 && rawIdx < meta.rawLines.length) {
					view.onAssistantLine(topPad + i + 1, row.content, {
						lines: meta.rawLines,
						index: rawIdx,
					});
				}
			}
			const isSpacer = meta.spaced && target === meta.rowAbsStart;
			if (!kind || isSpacer) {
				blockOfClipped.push(-1);
				blockIsSpacerRow.push(isSpacer);
				continue;
			}
			if (memberChunk !== chunkIndex) {
				memberChunk = chunkIndex;
				memberStart = -1;
			}
			if ((row.group?.length ?? 0) > 1 && /[├└]─ /.test(clipped[i]!.replace(/\x1b\[[0-9;]*m/g, ""))) {
				memberStart = i;
			}
			blockOfClipped.push(chunkIndex * 100_000 + memberStart + 1);
			blockIsSpacerRow.push(false);
		}
	} else {
		let chunkIndex = 0;
		let chunkStart = 0;
		let chunkEnd = orderedChunks[0]?.length ?? 0;
		let memberStart = -1;
		let memberChunk = -1;

		for (let i = 0; i < clipped.length; i++) {
			const t = i + frameStart - wirePresenceLines.length;
			if (t < 0 || t >= transcript.length - bannerRows) {
				blockOfClipped.push(-1);
				blockIsSpacerRow.push(false);
				continue;
			}
			const target = windowStart + t;
			while (chunkIndex < orderedChunks.length && chunkEnd <= target) {
				chunkStart = chunkEnd;
				chunkIndex += 1;
				chunkEnd += orderedChunks[chunkIndex]?.length ?? 0;
			}
			const rowIdx = chunkIndex - 2;
			const kind = rowIdx >= 0 ? revHoverKind[rowIdx] : null;
			if (kind === "assistant" && view.onAssistantLine) {
				const visible = orderedChunks[chunkIndex]!;
				const row = assistantRows.get(visible);
				if (row) view.onAssistantLine(topPad + i + 1, row.content, {
					lines: row.lines, index: row.lines.length - visible.length + target - chunkStart,
				});
			}
			const isSpacer = rowIdx >= 0 && revHasSpacer[rowIdx] && target === chunkStart;
			if (chunkIndex < 2 || rowIdx < 0 || !kind || isSpacer) {
				blockOfClipped.push(-1);
				blockIsSpacerRow.push(isSpacer);
				continue;
			}
			if (memberChunk !== chunkIndex) {
				memberChunk = chunkIndex;
				memberStart = -1;
			}
			if ((revGroupSize[rowIdx] ?? 0) > 1 && /[├└]─ /.test(clipped[i]!.replace(/\x1b\[[0-9;]*m/g, ""))) {
				memberStart = i;
			}
			blockOfClipped.push(chunkIndex * 100_000 + memberStart + 1);
			blockIsSpacerRow.push(false);
		}
	}
	blockOfClipped.forEach((b, i) => {
		tui3HoverBlockByScreenRow[i + 1 + topPad] = b;
	});

	const hoveredBlock = hoveredRow !== null ? blockOfClipped[hoveredRow - 1 - topPad] : undefined;
	if (hoveredBlock !== undefined && hoveredBlock >= 0) {
		const wholeChunk = hoveredBlock % 100_000 === 0;
		const chunkOf = (b: number) => Math.floor(b / 100_000);
		const glowFg = theme.mode === "dark" ? "rgb(255,255,255)" : "rgb(15,18,24)";
		const panelBgSeq = bgSgr(theme.panelBg);
		const elevatedBgSeq = bgSgr(theme.elevatedBg);
		const codeBgSeq = bgSgr(theme.codeBg);
		let seenHeaderForBlock = false;
		for (let i = 0; i < clipped.length; i++) {
			const b = blockOfClipped[i]!;
			if (b < 0 || blockIsSpacerRow[i]) continue;
			if (wholeChunk ? chunkOf(b) !== chunkOf(hoveredBlock) : b !== hoveredBlock) continue;
			const targetRowIdx = chunkOf(b) - 2;
			const kind = useIncrementalLayout
				? (() => {
						const r = displayRows[targetRowIdx];
						return r?.kind === "tool" || r?.kind === "thinking" || r?.kind === "user" || r?.kind === "assistant"
							? r.kind
							: null;
					})()
				: revHoverKind[targetRowIdx];
			if (!kind) continue;
			const line = clipped[i]!;
			const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
			const isBlank = plain.trim().length === 0;
			const isCodeBoxLine =
				kind === "assistant" &&
				((codeBgSeq && line.includes(codeBgSeq)) ||
					(panelBgSeq && line.includes(panelBgSeq)) ||
					(elevatedBgSeq && line.includes(elevatedBgSeq)) ||
					/^\s*[╭│╰▎]/.test(plain));
			// Illuminate tool/thinking primary headers in bold white and user/assistant
			// message lines in crisp white while preserving syntax colors on code/diff bodies.
			let brightFg: string | undefined;
			let boldGlow = true;
			if (kind === "thinking" && !seenHeaderForBlock) {
				brightFg = theme.accentThinking;
				boldGlow = true;
			} else if (kind === "tool" && !seenHeaderForBlock) {
				brightFg = glowFg;
				boldGlow = true;
			} else if (kind === "user" && !isBlank) {
				brightFg = glowFg;
				boldGlow = false;
			} else if (kind === "assistant" && !isBlank && !isCodeBoxLine) {
				brightFg = glowFg;
				boldGlow = false;
			}
			seenHeaderForBlock = true;
			clipped[i] = recolorCardHoverRow(
				line,
				width,
				theme.canvasBg,
				theme.hoverBg,
				2,
				brightFg,
				boldGlow,
			);
		}
	}

	const emptyCanvasRows = new Array<string>(Math.max(0, bodyHeight - clipped.length))
		.fill(paintSurfaceBand("", width, theme.canvasBg));
	let screenRaw = [
		...headerStripLines,
		...emptyCanvasRows,
		...clipped,
	];

	let wireHitMap: WireHitMap | null = null;
	if (wireDockWide) {
		const dockWidth = tui3WireDockWidth(width);
		const dockStartIdx = headerStripLines.length;
		const visibleTranscriptRows = Math.max(
			0,
			Math.min(clipped.length, wirePresenceLines.length + transcript.length - frameStart),
		);
		const dockEndIdx = headerStripLines.length + emptyCanvasRows.length + visibleTranscriptRows;
		const dockMaxRows = Math.max(0, dockEndIdx - dockStartIdx);
		if (dockMaxRows >= 4) {
			const activeWireTarget = /^\/wire\s+send\s+(\S+)/i.exec(state.input.trimStart())?.[1] ?? null;
			const wireDockLayout = renderTui3WireDock(wireAgents, {
				width: dockWidth,
				maxRows: dockMaxRows,
				theme,
				hoveredPeerId: state.hoveredWirePeerId ?? null,
				activeTarget: activeWireTarget,
			});
			screenRaw = composeTui3RightWireDock(
				screenRaw,
				wireDockLayout.lines,
				width,
				dockWidth,
				dockStartIdx,
				dockEndIdx,
				theme,
			);
			const actualDockWidth = Math.min(dockWidth, Math.max(4, width - 4));
			const leftWidth = Math.max(0, width - actualDockWidth - 1);
			if (leftWidth > 0) {
				wireHitMap = {
					leftCol: leftWidth + 2,
					rightCol: width,
					closeRow: dockStartIdx + 1,
					kind: "dock",
					rows: wireDockLayout.peerRows
						.filter((r) => dockStartIdx + r.offset < dockEndIdx)
						.map((r) => ({
							row: dockStartIdx + r.offset + 1,
							id: r.id,
							hostname: r.hostname,
							target: r.target,
						})),
				};
			}
		}
	} else if (wirePickerLayout && overlayLines.length > 0) {
		const overlayFrameStart =
			wirePresenceLines.length +
			transcript.length +
			shellCommandRailLines.length +
			activityBarLines.length +
			toolOverlayLines.length +
			closedSummarySpacerLines.length +
			closedSummaryLines.length +
			verdictLines.length +
			composerSpacerLines.length +
			liveRailLines.length +
			liveRailSpacerLines.length +
			menuLines.length;
		const toScreenRow = (offset: number): number | null => {
			if (offset >= panelH) return null;
			const f = overlayFrameStart + 1 + offset;
			if (f < frameStart || f >= frameStart + clipped.length) return null;
			return topPad + (f - frameStart) + 1;
		};
		wireHitMap = {
			leftCol: 3,
			rightCol: Math.max(3, width - 2),
			closeRow: toScreenRow(0) ?? 0,
			kind: "picker",
			rows: wirePickerLayout.peerRows.flatMap((r) => {
				const row = toScreenRow(r.offset);
				return row === null ? [] : [{ row, id: r.id, hostname: r.hostname, target: r.target }];
			}),
		};
	}
	view.onWireHitMap?.(wireHitMap);

	let sessionPickerHitMap: SessionPickerHitMap | null = null;
	if (sessionPickerLayout && overlayLines.length > 0) {
		const overlayFrameStart =
			wirePresenceLines.length +
			transcript.length +
			shellCommandRailLines.length +
			activityBarLines.length +
			toolOverlayLines.length +
			closedSummarySpacerLines.length +
			closedSummaryLines.length +
			verdictLines.length +
			composerSpacerLines.length +
			liveRailLines.length +
			liveRailSpacerLines.length +
			menuLines.length;
		const toScreenRow = (offset: number): number | null => {
			if (offset < 0 || offset >= overlayLines.length) return null;
			const f = overlayFrameStart + offset;
			if (f < frameStart || f >= frameStart + clipped.length) return null;
			return topPad + (f - frameStart) + 1;
		};
		const tabRow = toScreenRow(sessionPickerLayout.tabRowOffset) ?? 0;
		sessionPickerHitMap = {
			tabRow,
			tabs: tabRow > 0 ? sessionPickerLayout.tabs : [],
			rows: sessionPickerLayout.listRows.flatMap((r) => {
				const row = toScreenRow(r.offset);
				return row === null ? [] : [{ row, leftCol: r.leftCol, rightCol: r.rightCol, index: r.index }];
			}),
		};
	}
	view.onSessionPickerHitMap?.(sessionPickerHitMap);

	const transcriptBase = wirePresenceLines.length;
	const firstTranscriptRow = topPad + Math.max(transcriptBase, frameStart) - frameStart + 1;
	const lastTranscriptRow = topPad + (transcriptBase + transcript.length - 1 - bannerRows) - frameStart + 1;
	const transcriptScreenRows = lastTranscriptRow >= firstTranscriptRow
		? { first: firstTranscriptRow, last: lastTranscriptRow }
		: null;
	view.onTranscriptRows?.(transcriptScreenRows);

	// Subtle 1-column scrollbar on the right canvas edge only when active conversation overflows.
	if (
		!welcomeShown &&
		fullTranscriptLines > transcriptHeight &&
		reportedMax > 0 &&
		!wireDockWide &&
		width >= 24 &&
		transcriptScreenRows &&
		!overlayOwnsInput
	) {
		const rowStart = Math.max(headerStripLines.length, transcriptScreenRows.first - 1);
		const rowEnd = Math.min(screenRaw.length - 2, transcriptScreenRows.last - 1);
		const trackH = rowEnd - rowStart + 1;
		if (trackH >= 3) {
			const thumbH = Math.max(1, Math.min(trackH, Math.round((trackH / Math.max(trackH + 1, fullTranscriptLines)) * trackH)));
			const scrollRatio = 1 - Math.min(manualScroll, reportedMax) / reportedMax;
			const thumbTop = rowStart + Math.round(scrollRatio * Math.max(0, trackH - thumbH));
			const canvasBgSeq = bgSgr(theme.canvasBg);
			const thumbCh = `${canvasBgSeq}${paintFg("┃", manualScroll > 0 ? theme.accentPrimary : theme.textMuted)}${RESET}`;
			const trackCh = `${canvasBgSeq}${paintFg("│", theme.hairline)}${RESET}`;
			for (let r = rowStart; r <= rowEnd; r++) {
				const ch = r >= thumbTop && r < thumbTop + thumbH ? thumbCh : trackCh;
				screenRaw[r] = `${fitWidth(screenRaw[r]!, width - 1)}${ch}`;
			}
		}
	}

	const screen = screenRaw.map((l, idx, arr) =>
		fitWidth(l, idx === arr.length - 1 ? Math.max(1, width - 1) : width),
	);

	const span =
		state.selectionSpan && transcriptScreenRows
			? clampSelectionRows(state.selectionSpan, transcriptScreenRows.first, transcriptScreenRows.last)
			: state.selectionSpan;
	return span ? screen.map((ln, idx) => highlightSelection(ln, idx + 1, span)) : screen;
}
