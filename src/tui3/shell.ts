import { homedir } from "node:os";
import type { TranscriptAttachment, TranscriptRow } from "../interactive-core/turn-state.ts";
import { filteredThemeNames } from "../tui2/shared/theme-picker.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import { ultraComposerBackground } from "../tui2/sparkle.ts";
import { describeAttachment, liveActivityPhase, liveVerbFor } from "../tui2/view.ts";
import type {
	SessionTabHit,
	SessionTabItem,
	SessionTabsHitMap,
	ThemePickerView,
	ViewState,
	WelcomeSessionCard,
} from "../tui2/view-state.ts";
import {
	orderWireDockAgents,
	type WireDockLayout,
	type WireDockPeerRow,
	wirePeerName,
	wirePeerTarget,
} from "../tui2/view-wire-dock.ts";
import {
	bgSgr,
	clipAnsi,
	fitWidth,
	mixRgb,
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	parseRgb,
	RESET,
	visibleWidth,
} from "./ansi-compose.ts";
import { getTui3Theme, type Tui3Theme } from "./theme.ts";
import { brailleSpinnerGlyph, renderTui3ActivityStatus, type ThoughtMode } from "./thought-light.ts";

function shortenHome(path: string): string {
	const home = homedir();
	if (!home) return path;
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function compactCount(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const NAKATA_DESKTOP_MARK = [
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣠⡾⠟⠛⢷⣄⠀⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⣴⣾⣿⣦⡀⢀⣾⠟⠀⠀⠀⠀⠙⠦⣀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⢠⣾⡿⠋⠀⣻⣿⣟⠁⠀⠀⢐⣷⣤⣤⣤⣬⣥⡤⢶⡀⠀⠀⠀",
	"⠀⠀⢀⣴⣿⠏⢀⡴⠊⠁⠀⠉⢉⣁⣤⠾⢣⠗⣴⠀⡆⢶⠘⢦⠳⢦⣤⠀",
	"⣀⣴⣿⠟⠃⢼⣿⠴⠶⢒⣶⣦⠀⠉⠀⠓⠶⠶⠷⠶⠶⠶⠒⠒⣿⠀⠀⠀",
	"⠉⠉⠁⠀⠀⠀⠀⢀⣴⡿⠟⠁⢀⣀⣤⣤⡶⠶⠒⠚⠛⠛⠛⠛⠛⠒⠶⠤",
	"⠀⠀⠀⠀⠀⠀⠀⢻⣿⣶⣾⠿⠟⠋⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
];

/** Centered welcome canvas featuring the Nakata sumi-e Braille logo without bulky block text. */
export function renderTui3Welcome(
	recentSessions: WelcomeSessionCard[] | undefined,
	width: number,
	theme: Tui3Theme,
	modelName: string,
	cwd: string,
	tip?: string,
	maxHeight = 24,
	_animationTimeMs = 0,
): string[] {
	const out: string[] = [];
	const pushBlank = (n = 1) => {
		for (let i = 0; i < n; i++) out.push(paintSurfaceBand("", width, theme.canvasBg));
	};

	const centerLine = (styled: string): string => {
		const vis = visibleWidth(styled);
		const pad = Math.max(0, Math.floor((width - vis) / 2));
		return paintSurfaceBand(`${" ".repeat(pad)}${styled}`, width, theme.canvasBg);
	};

	const modelText = modelName?.trim() || "model";
	const shortCwd = shortenHome(cwd || "~");
	const sessions = recentSessions && recentSessions.length > 0 && maxHeight >= 16 ? recentSessions.slice(0, 3) : [];
	const useSideBySide = width >= 62 && maxHeight >= 11;
	const useCenteredLogo = !useSideBySide && width >= 30 && maxHeight >= 12;

	const headerRows = useSideBySide ? NAKATA_DESKTOP_MARK.length : useCenteredLogo ? NAKATA_DESKTOP_MARK.length + 2 : 2;
	const extraRows = 2 + (sessions.length > 0 ? sessions.length + 1 : 0) + (tip ? 1 : 0);
	const topPad = Math.max(1, Math.floor((maxHeight - (headerRows + extraRows)) / 3));
	pushBlank(topPad);

	if (useSideBySide) {
		const markW = 28;
		const gap = 3;
		const rightMax = Math.max(24, width - markW - gap - 4);
		const titleRow = `${paintFgBold("nakata", theme.textPrimary)} ${paintFg("·", theme.textDim)} ${paintFg(clipAnsi(modelText, Math.max(6, rightMax - 9)), theme.textSecondary)}`;
		const cwdRow = paintFg(clipAnsi(shortCwd, rightMax), theme.textMuted);
		const rightRows: string[] = ["", "", titleRow, cwdRow, "", "", ""];
		const rightWidth = Math.max(...rightRows.map((l) => visibleWidth(l)));
		const blockW = markW + gap + rightWidth;
		const leftPad = " ".repeat(Math.max(0, Math.floor((width - blockW) / 2)));
		const spacer = " ".repeat(gap);
		for (let i = 0; i < NAKATA_DESKTOP_MARK.length; i++) {
			const mark = paintFg(NAKATA_DESKTOP_MARK[i]!, theme.accentPrimary);
			const right = rightRows[i] ?? "";
			const line = right ? `${leftPad}${mark}${spacer}${right}` : `${leftPad}${mark}`;
			out.push(paintSurfaceBand(line, width, theme.canvasBg));
		}
	} else if (useCenteredLogo) {
		for (const row of NAKATA_DESKTOP_MARK) {
			out.push(centerLine(paintFg(row, theme.accentPrimary)));
		}
		pushBlank(1);
		const meta = `${paintFgBold("nakata", theme.textPrimary)} ${paintFg("·", theme.textDim)} ${paintFg(clipAnsi(modelText, Math.max(8, width - 16)), theme.textSecondary)} ${paintFg("·", theme.textDim)} ${paintFg(clipAnsi(shortCwd, Math.max(8, Math.floor((width - 8) / 2))), theme.textMuted)}`;
		out.push(centerLine(clipAnsi(meta, Math.max(8, width - 4))));
	} else {
		out.push(
			centerLine(
				`${paintFg("●", theme.accentPrimary)} ${paintFgBold("nakata", theme.textPrimary)} ${paintFg("·", theme.textDim)} ${paintFg(clipAnsi(`${modelText} · ${shortCwd}`, Math.max(8, width - 14)), theme.textMuted)}`,
			),
		);
	}
	pushBlank(1);

	if (sessions.length > 0) {
		for (const s of sessions) {
			const seq = s.seq !== undefined ? paintFg(`#${s.seq} `, theme.accentPrimary) : "";
			const line = `${paintFg("›", theme.accentSecondary)} ${seq}${paintFg(s.title.slice(0, Math.max(12, width - 16)), theme.textMuted)}`;
			out.push(centerLine(line));
		}
		pushBlank(1);
	}

	if (tip) {
		out.push(centerLine(paintFg(clipAnsi(tip, Math.max(12, width - 6)), theme.textDim)));
	}
	const hints = `${paintFg("/theme", theme.textSecondary)}  ${paintFg("/diff", theme.textSecondary)}  ${paintFg("/resume", theme.textSecondary)}`;
	out.push(centerLine(hints));
	return out;
}

const DARK_COMPOSER_MODE_BG: Record<string, string> = {
	acceptEdits: "rgb(70,26,30)",
	plan: "rgb(24,45,72)",
	autoMode: "rgb(24,58,35)",
};

function composerSurfaceBg(
	permissionMode: string | undefined,
	isUltra: boolean,
	animationTimeMs: number,
	railColor: string,
	theme: Tui3Theme,
): string {
	const usesModeHighlight =
		permissionMode === "acceptEdits" ||
		permissionMode === "plan" ||
		permissionMode === "autoMode";
	if (theme.mode === "light") {
		if (!isUltra && !usesModeHighlight) {
			return theme.elevatedBg;
		}
		const baseRgb = parseRgb(theme.elevatedBg);
		const accentRgb = parseRgb(railColor);
		return baseRgb && accentRgb ? mixRgb(baseRgb, accentRgb, 0.16) : theme.elevatedBg;
	}
	if (permissionMode && DARK_COMPOSER_MODE_BG[permissionMode]) {
		return DARK_COMPOSER_MODE_BG[permissionMode]!;
	}
	if (isUltra) return ultraComposerBackground(animationTimeMs);
	return theme.elevatedBg;
}

function composerRailColor(permissionMode: string | undefined, isUltra: boolean, theme: Tui3Theme): string {
	if (isUltra) return theme.accentThinking;
	switch (permissionMode) {
		case "acceptEdits":
			return theme.accentError;
		case "plan":
			return theme.accentSecondary;
		case "autoMode":
			return theme.accentSuccess;
		case "bypassPermissions":
		case "dontAsk":
			return theme.accentWarning;
		default:
			return theme.accentPrimary;
	}
}

function paintComposerSegment(
	slice: string,
	start: number,
	end: number,
	selection: { start: number; end: number } | null | undefined,
	fg: string,
): string {
	if (!slice) return "";
	if (!selection || end <= selection.start || start >= selection.end) {
		return paintFg(slice, fg);
	}
	const selStart = Math.max(0, selection.start - start);
	const selEnd = Math.min(slice.length, selection.end - start);
	const before = slice.slice(0, selStart);
	const mid = slice.slice(selStart, selEnd);
	const after = slice.slice(selEnd);
	return `${paintFg(before, fg)}\x1b[7m${paintFg(mid, fg)}\x1b[27m${paintFg(after, fg)}`;
}

function renderContextGauge(
	contextTokens: number | undefined,
	contextLimit: number | undefined,
	theme: Tui3Theme,
	labelColor: string = theme.textMuted,
	compact = false,
): string {
	if (contextTokens === undefined || !contextLimit || contextLimit <= 0) return "";
	const ratio = Math.max(0, Math.min(1, contextTokens / contextLimit));
	const pct = Math.round(ratio * 100);
	if (compact) {
		return paintFg(`${pct}%`, ratio >= 0.85 ? theme.accentError : labelColor);
	}
	const cells = 4;
	const filled = ratio > 0 ? Math.max(1, Math.min(cells, Math.round(ratio * cells))) : 0;
	const fillColor =
		ratio >= 0.85 ? theme.accentError : ratio >= 0.65 ? theme.accentWarning : theme.accentSecondary;
	const bar = `${paintFg("▪".repeat(filled), fillColor)}${paintFg("░".repeat(cells - filled), theme.textDim)}`;
	return `${bar} ${paintFg(`ctx ${pct}%`, ratio >= 0.85 ? theme.accentError : labelColor)}`;
}

/**
 * Floating obsidian prompt slab on `elevatedBg` with Nakata's
 * architectural `╭ │ ╰` left-bracket rail, `›` chevron prompt glyph, and
 * embedded `mode · model · effort` + `+diff · ctx` row.
 */
export function renderTui3Composer(options: {
	input: string;
	cursor: number;
	width: number;
	theme: Tui3Theme;
	chips?: Array<{ start: number; end: number; label: string }>;
	permissionMode?: string;
	selection?: { start: number; end: number } | null;
	isUltra?: boolean;
	busy?: boolean;
	animationTimeMs?: number;
	composerTarget?: string;
	modelName?: string;
	effort?: string;
	contextTokens?: number;
	contextLimit?: number;
	sessionDiff?: ViewState["sessionDiff"];
}): string[] {
	const {
		input,
		cursor,
		width,
		theme,
		chips = [],
		permissionMode = "default",
		selection,
		isUltra = false,
		busy = false,
		animationTimeMs = 0,
		composerTarget,
		modelName,
		effort,
		contextTokens,
		contextLimit,
		sessionDiff,
	} = options;
	if (width <= 6) return [];
	const marginX = 2;
	const railColor = composerRailColor(permissionMode, isUltra, theme);
	const topRail = { char: "╭", fg: railColor, padLeft: 2 };
	const midRail = { char: "│", fg: railColor, padLeft: 2 };
	const bottomRail = { char: "╰", fg: railColor, padLeft: 2 };
	const cardInnerW = Math.max(1, width - 8);
	const bodyTextW = Math.max(1, cardInnerW - 2);
	const bg = composerSurfaceBg(permissionMode, isUltra, animationTimeMs, railColor, theme);
	const clamped = Math.max(0, Math.min(cursor, input.length));

	const brailleGlyph = busy ? brailleSpinnerGlyph(theme.name, animationTimeMs) : "";
	const cursorGlyph = `${bgSgr(theme.textPrimary)}${paintFg(" ", theme.canvasBg)}\x1b[49m`;
	const promptMark = `${paintFgBold("›", railColor)} `;
	const bodyLines: string[] = [];

	if (input.length === 0) {
		const dest = composerTarget?.trim();
		const hint = dest ? `Ask ${dest}…` : "Ask anything";
		const hintColor = bg !== theme.elevatedBg ? theme.textSecondary : theme.textMuted;
		bodyLines.push(`${promptMark}${cursorGlyph}${paintFg(clipAnsi(hint, Math.max(1, bodyTextW - 1)), hintColor)}`);
	} else {
		const collapsible = chips.filter((c) => clamped <= c.start || clamped >= c.end);
		let rendered = "";
		let pos = 0;
		let placed = false;
		for (const chip of collapsible) {
			const before = input.slice(pos, chip.start);
			if (!placed && clamped >= pos && clamped <= chip.start) {
				const cut = clamped - pos;
				rendered +=
					paintComposerSegment(before.slice(0, cut), pos, pos + cut, selection, theme.textPrimary) +
					cursorGlyph +
					paintComposerSegment(before.slice(cut), pos + cut, chip.start, selection, theme.textPrimary);
				placed = true;
			} else {
				rendered += paintComposerSegment(before, pos, chip.start, selection, theme.textPrimary);
			}
			rendered += paintComposerSegment(chip.label, chip.start, chip.end, selection, theme.accentSecondary);
			pos = chip.end;
		}
		const tail = input.slice(pos);
		if (!placed) {
			const cut = clamped - pos;
			rendered +=
				paintComposerSegment(tail.slice(0, cut), pos, pos + cut, selection, theme.textPrimary) +
				cursorGlyph +
				paintComposerSegment(tail.slice(cut), pos + cut, input.length, selection, theme.textPrimary);
		} else {
			rendered += paintComposerSegment(tail, pos, input.length, selection, theme.textPrimary);
		}
		const wrapped = wrapLine(rendered, bodyTextW);
		wrapped.forEach((ln, idx) => {
			bodyLines.push(`${idx === 0 ? promptMark : "  "}${ln}`);
		});
	}

	const modeName = (() => {
		switch (permissionMode) {
			case "plan":
				return "Plan Mode";
			case "autoMode":
				return "Auto Mode";
			case "acceptEdits":
				return "Accept Edits";
			case "bypassPermissions":
			case "dontAsk":
				return "Bypass";
			default:
				return "";
		}
	})();
	const agentLabel = isUltra
		? modeName
			? `Ultra · ${modeName}`
			: "Ultra"
		: composerTarget?.trim()
			? modeName
				? `${composerTarget.trim()} · ${modeName}`
				: composerTarget.trim()
			: modeName || "Nakata";
	const metaParts = [isUltra ? paintFgBold(agentLabel, railColor) : paintFg(agentLabel, railColor)];
	if (modelName) metaParts.push(paintFg(modelName, theme.textPrimary));
	if (effort) metaParts.push(paintFgBold(effort, theme.accentWarning));
	const braillePrefix = brailleGlyph ? `${paintFgBold(brailleGlyph, railColor)} ` : "";
	const dotColor = bg !== theme.elevatedBg ? theme.textSecondary : theme.textDim;
	const metaLeft = `${braillePrefix}${metaParts.join(paintFg(" · ", dotColor))}`;
	const diffBadge =
		sessionDiff && (sessionDiff.add > 0 || sessionDiff.del > 0)
			? `${paintFgBold(`+${sessionDiff.add}`, theme.diffAddSign)} ${paintFgBold(`-${sessionDiff.del}`, theme.diffDelSign)}`
			: "";
	const ctxLabelColor = bg !== theme.elevatedBg ? theme.textSecondary : theme.textMuted;
	const ctxGauge = renderContextGauge(
		contextTokens,
		contextLimit,
		theme,
		ctxLabelColor,
	);
	const ctxCompact = renderContextGauge(
		contextTokens,
		contextLimit,
		theme,
		ctxLabelColor,
		true,
	);
	const sep = paintFg(" · ", dotColor);
	const fullRight = [diffBadge, ctxGauge].filter(Boolean).join(sep);
	const compactRight = [diffBadge, ctxCompact].filter(Boolean).join(sep);
	const leftW = visibleWidth(metaLeft);
	let renderedLeft = metaLeft;
	let metaRight = "";
	if (diffBadge) {
		if (fullRight && leftW + 2 + visibleWidth(fullRight) <= cardInnerW) {
			metaRight = fullRight;
		} else if (compactRight && leftW + 2 + visibleWidth(compactRight) <= cardInnerW) {
			metaRight = compactRight;
		} else if (leftW + 2 + visibleWidth(diffBadge) <= cardInnerW) {
			metaRight = diffBadge;
		} else {
			const diffW = visibleWidth(diffBadge);
			const minLeftForDiff = 10;
			if (cardInnerW >= diffW + 2 + minLeftForDiff) {
				renderedLeft = clipAnsi(metaLeft, cardInnerW - 2 - diffW);
				metaRight = diffBadge;
			}
		}
	} else if (ctxGauge && leftW + 2 + visibleWidth(ctxGauge) <= cardInnerW) {
		metaRight = ctxGauge;
	} else if (ctxCompact && leftW + 2 + visibleWidth(ctxCompact) <= cardInnerW) {
		metaRight = ctxCompact;
	}
	const renderedLeftW = visibleWidth(renderedLeft);
	const rightW = visibleWidth(metaRight);
	const metaRow =
		metaRight
			? `${renderedLeft}${" ".repeat(Math.max(2, cardInnerW - renderedLeftW - rightW))}${metaRight}`
			: clipAnsi(renderedLeft, cardInnerW);

	return [
		paintCardRow("", width, theme.canvasBg, bg, marginX, topRail),
		...bodyLines.map((ln) => paintCardRow(ln, width, theme.canvasBg, bg, marginX, midRail)),
		paintCardRow("", width, theme.canvasBg, bg, marginX, midRail),
		paintCardRow(metaRow, width, theme.canvasBg, bg, marginX, bottomRail),
	];
}

/** Subtle pinned session top bar when scrolled (1 line on `panelBg`, topic + scroll/model only). */
export function renderTui3SessionHeader(
	state: ViewState,
	width: number,
	theme: Tui3Theme,
	scrollPct?: number,
): string[] {
	if (width <= 12) return [];
	const repo = state.cwd === homedir() ? "~" : state.cwd.split("/").filter(Boolean).pop() || "~";
	const firstUser = (state.rows ?? []).find((r) => r.kind === "user" && r.content.trim());
	const rawTopic = firstUser ? firstUser.content.replace(/\s+/g, " ").trim() : repo;
	const maxTopic = Math.max(12, Math.floor(width * 0.52));
	const topic = rawTopic.length > maxTopic ? `${rawTopic.slice(0, maxTopic - 1)}…` : rawTopic;

	const left = `  ${paintFg("●", theme.accentPrimary)} ${paintFg(topic, theme.textPrimary)}`;
	const rightParts: string[] = [];
	if (scrollPct !== undefined) {
		rightParts.push(paintFg(`↑ ${scrollPct}%`, theme.accentSecondary));
	}
	if (state.modelName) {
		rightParts.push(paintFg(state.modelName, theme.textMuted));
	}
	const right = rightParts.length > 0 ? `${rightParts.join(paintFg(" · ", theme.textDim))}  ` : "";
	const gap = width - visibleWidth(left) - visibleWidth(right);
	const line = gap >= 2 ? `${left}${" ".repeat(gap)}${right}` : clipAnsi(left, width);
	return [paintSurfaceBand(line, width, theme.panelBg)];
}

function clipTabLabel(raw: string, maxChars: number): string {
	const clean = raw.replace(/\s+/g, " ").trim() || "session";
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Quiet, translucent top session tab strip showing open/recent sessions in
 * stable order with subtle hairline dividers, an elevated active tab pill,
 * optional per-tab close button (`×`), and a crisp `+` new-session chip.
 */
export function renderTui3SessionTabs(
	tabs: readonly SessionTabItem[],
	options: {
		width: number;
		theme: Tui3Theme;
		busy?: boolean;
		hoveredId?: string | null;
		scrollPct?: number;
	},
): { line: string; hitMap: SessionTabsHitMap } | null {
	const { width, theme, busy, hoveredId, scrollPct } = options;
	if (tabs.length === 0 || width < 36) return null;

	const canvasRgb = parseRgb(theme.canvasBg);
	const panelRgb = parseRgb(theme.panelBg);
	const elevatedRgb = parseRgb(theme.elevatedBg);
	const stripBg = canvasRgb && panelRgb ? mixRgb(canvasRgb, panelRgb, 0.38) : theme.canvasBg;
	const activeBg = canvasRgb && elevatedRgb ? mixRgb(canvasRgb, elevatedRgb, 0.9) : theme.elevatedBg;
	const plusRestBg = canvasRgb && elevatedRgb ? mixRgb(canvasRgb, elevatedRgb, 0.48) : theme.panelBg;
	const stripSeq = bgSgr(stripBg);
	const activeSeq = bgSgr(activeBg);
	const hoverSeq = bgSgr(theme.hoverBg);
	const plusRestSeq = bgSgr(plusRestBg);

	const scrollPlain = scrollPct !== undefined ? `↑ ${scrollPct}%` : "";
	const scrollStyled = scrollPlain ? paintFg(scrollPlain, theme.accentSecondary) : "";
	const plusHovered = hoveredId === "__new__";
	const plusWidth = 3; // " + "
	const rightReserve = (scrollPlain ? scrollPlain.length + 2 : 0) + plusWidth + 3;
	const maxTabBarCol = Math.max(14, width - rightReserve);
	const canCloseActive = tabs.length > 1 && width >= 54;
	const activeIdx = Math.max(0, tabs.findIndex((t) => t.active));
	const visibleTabs = tabs.length <= 5 ? tabs : tabs.slice(0, 5);
	const maxLabelPerTab = Math.max(
		10,
		Math.min(22, Math.floor((maxTabBarCol - 4) / Math.max(1, visibleTabs.length)) - 6),
	);

	const hits: SessionTabHit[] = [];
	let out = `${stripSeq} `;
	let col = 2; // 1-based next column after 1-cell left margin

	for (let i = 0; i < visibleTabs.length; i++) {
		const tab = visibleTabs[i]!;
		const isActive = Boolean(tab.active);
		const isHovered = !isActive && hoveredId === tab.id;
		const isCloseHovered = isActive && hoveredId === `close:${tab.id}`;
		const remaining = maxTabBarCol - col + 1;
		if (remaining < 9) break;

		const showClose = isActive && canCloseActive && remaining >= 12;
		const chromeW = isActive ? (showClose ? 6 : 4) : 3;
		const labelCap = Math.min(
			isActive ? Math.max(maxLabelPerTab + 4, 16) : maxLabelPerTab,
			remaining - chromeW,
		);
		if (labelCap < 4) break;
		const label = clipTabLabel(tab.title, labelCap);

		if (isActive) {
			const rail = paintFg("▎", busy ? theme.accentThinking : theme.accentPrimary);
			const text = paintFgBold(label, theme.textPrimary);
			const bodyContent = `${rail} ${text} `;
			const bodyW = visibleWidth(bodyContent);
			const closeContent = showClose
				? `${paintFg("×", isCloseHovered ? theme.accentError : theme.textDim)} `
				: "";
			const closeW = showClose ? visibleWidth(closeContent) : 0;
			if (col + bodyW + closeW - 1 > maxTabBarCol) break;

			const bodyStart = col;
			const bodyEnd = col + bodyW - 1;
			hits.push({ startCol: bodyStart, endCol: bodyEnd, id: tab.id, active: true, action: "switch" });
			out += `${activeSeq}${bodyContent.replaceAll(RESET, `${RESET}${activeSeq}`)}`;
			col += bodyW;

			if (showClose) {
				const closeStart = col;
				const closeEnd = col + closeW - 1;
				hits.push({ startCol: closeStart, endCol: closeEnd, id: tab.id, active: true, action: "close" });
				const closeBgSeq = isCloseHovered ? hoverSeq : activeSeq;
				out += `${closeBgSeq}${closeContent.replaceAll(RESET, `${RESET}${closeBgSeq}`)}`;
				col += closeW;
			}
			out += stripSeq;
		} else {
			const text = paintFg(label, isHovered ? theme.textPrimary : theme.textMuted);
			const pillBgSeq = isHovered ? hoverSeq : stripSeq;
			const pillContent = ` ${text} `;
			const pillW = visibleWidth(pillContent);
			if (col + pillW - 1 > maxTabBarCol) break;

			const startCol = col;
			const endCol = col + pillW - 1;
			hits.push({ startCol, endCol, id: tab.id, active: false, action: "switch" });
			out += `${pillBgSeq}${pillContent.replaceAll(RESET, `${RESET}${pillBgSeq}`)}${stripSeq}`;
			col += pillW;
		}

		// Subtle hairline divider between adjacent inactive tabs; active pill already
		// carries built-in surface contrast and padding so no extra blank spacer is needed.
		if (i < visibleTabs.length - 1 && col + 1 <= maxTabBarCol) {
			const nextIsActive = i + 1 === activeIdx;
			if (!isActive && !nextIsActive) {
				out += `${stripSeq}${paintFg("│", theme.hairline)}${stripSeq}`;
				col += 1;
			}
		}
	}

	const plusStart = col;
	const plusEnd = col + plusWidth - 1;
	if (plusEnd <= width - (scrollPlain ? scrollPlain.length + 2 : 1)) {
		const plusBg = plusHovered ? hoverSeq : plusRestSeq;
		const plusText = plusHovered
			? paintFgBold("+", theme.accentPrimary)
			: paintFg("+", theme.textSecondary);
		out += `${plusBg} ${plusText} ${stripSeq}`;
		hits.push({ startCol: plusStart, endCol: plusEnd, id: "__new__", action: "new" });
		col += plusWidth;
	}

	const trailingRight = scrollStyled ? `${scrollStyled}  ` : "";
	const trailingW = scrollPlain ? scrollPlain.length + 2 : 0;
	const gap = Math.max(0, width - (col - 1) - trailingW);
	out += `${stripSeq}${" ".repeat(gap)}${trailingRight}${RESET}`;

	return {
		line: fitWidth(out, width),
		hitMap: { row: 1, items: hits },
	};
}

/** Route ViewState busy/tool state to TUI3's Knight-Rider scanner above the prompt. */
export function renderTui3LiveRail(
	state: Pick<ViewState, "busy" | "busyElapsedMs" | "animationTimeMs" | "rows" | "toolOverlay">,
	width: number,
	theme: Tui3Theme,
): string[] {
	if (!state.busy) return [];
	const elapsedMs = Math.max(0, state.busyElapsedMs ?? 0);
	const animationTimeMs = Math.max(0, state.animationTimeMs ?? elapsedMs);
	const overlayEntry = [...(state.toolOverlay?.entries ?? [])]
		.reverse()
		.find((e) => e.status === "live" && e.name === "Bash");
	const overlayPhase = overlayEntry
		? (() => {
			const { verb, kind } = liveVerbFor(overlayEntry.name, overlayEntry.preview);
			return {
				verb,
				kind,
				target: overlayEntry.preview?.trim().split("\n")[0],
				reads: 0,
				searches: 0,
				gitChecks: 0,
				commands: 1,
				recovering: false,
			};
		})()
		: null;
	const phase = liveActivityPhase(state.rows ?? []) ?? overlayPhase;
	const hasStreamingText = (state.rows ?? []).some((r) => r.kind === "assistant" && r.status === "live");

	let mode: ThoughtMode = "thinking";
	let verb = hasStreamingText ? "Responding" : "Thinking…";
	let target: string | undefined;
	let detailCounts: string | undefined;

	if (phase) {
		verb = phase.recovering ? "Recovering" : phase.verb;
		target = phase.target;
		mode = phase.recovering ? "recovering" : phase.kind === "edit" ? "edit" : "tool";
		const counts: string[] = [];
		if (phase.reads > 0) counts.push(`${phase.reads} read${phase.reads === 1 ? "" : "s"}`);
		if (phase.searches > 0) counts.push(`${phase.searches} search${phase.searches === 1 ? "" : "es"}`);
		if (phase.gitChecks > 0) counts.push(`${phase.gitChecks} git`);
		if (phase.commands > 0) counts.push(`${phase.commands} cmd`);
		if (counts.length > 0) detailCounts = counts.join(" · ");
	}

	const stalled = elapsedMs >= 60_000;

	return renderTui3ActivityStatus({
		busy: true,
		elapsedMs,
		animationTimeMs,
		verb,
		target,
		detailCounts,
		mode,
		stalled,
		width,
		theme,
	});
}

function permissionModeLabel(mode: string | undefined, theme: Tui3Theme): string {
	switch (mode) {
		case "plan":
			return paintFgBold("⏸ /plan mode", theme.accentSecondary);
		case "autoMode":
			return paintFgBold("⏵⏵ auto mode", theme.accentSuccess);
		case "acceptEdits":
			return paintFgBold("⏵⏵ accept edits", theme.accentError);
		case "bypassPermissions":
		case "dontAsk":
			return paintFgBold("⏵⏵ bypass permissions", theme.accentWarning);
		default:
			return paintFg("shift+tab mode", theme.textMuted);
	}
}

/** Quiet single-row status footer on `canvasBg`, keeping active mode prominently left-aligned. */
export function renderTui3Footer(
	state: ViewState,
	width: number,
	theme: Tui3Theme,
): string[] {
	if (width <= 0) return [];
	const modeBadge = permissionModeLabel(state.permissionMode, theme);
	const shortCwd = shortenHome(state.cwd);
	const cwdPart = paintFg(shortCwd, theme.textMuted);
	const leftCore: string[] = [`  ${modeBadge}`];
	if (state.needsYou && state.needsYou > 0) {
		leftCore.push(paintFgBold(`● Needs You (${state.needsYou})`, theme.accentError));
	}
	if (state.customStatus?.trim()) {
		leftCore.push(paintFg(state.customStatus.trim(), theme.accentSecondary));
	}
	if (state.copyHint) {
		leftCore.push(paintFgBold(state.copyHint, theme.accentSuccess));
	}

	const rightParts: string[] = [];
	const schedBadge = state.activeScheduleBadge?.trim();
	if (schedBadge) {
		// Blink pulse on the glyph while a schedule is live; the badge text
		// itself never disappears (no information loss between phases).
		const glyph = state.scheduleGlyphBlink ? "·" : "⏱";
		const on = !state.scheduleGlyphBlink;
		rightParts.push(
			on
				? paintFgBold(`${glyph} ${schedBadge}`, theme.accentSecondary)
				: paintFg(`${glyph} ${schedBadge}`, theme.textMuted),
		);
	}
	if (state.bgShells && state.bgShells > 0) {
		rightParts.push(paintFg(`↓ ${state.bgShells} shell${state.bgShells === 1 ? "" : "s"}`, theme.accentSecondary));
	}
	if (state.todoProgress && state.todoProgress.total > 0) {
		rightParts.push(paintFg(`✓ ${state.todoProgress.done}/${state.todoProgress.total}`, theme.accentSuccess));
	}
	if (state.wireStatus) {
		const wGlyph = state.wireStatus.error ? "⚠" : state.wireStatus.on ? "●" : "○";
		const wColor = state.wireStatus.error ? theme.accentError : state.wireStatus.on ? theme.accentSuccess : theme.textMuted;
		const onlinePeers = (state.wireAgents ?? []).filter((a) => a.status === "online").length;
		const count = onlinePeers > 0 ? ` · ${onlinePeers}` : "";
		const q = state.wireStatus.queued > 0 ? ` (${state.wireStatus.queued})` : "";
		const chevron = state.wireDockOpen ? "▴" : "▾";
		const wireLabel = `wire${count}${q}`;
		const hovered = Boolean(state.hoveredWireTrigger);
		const elevatedRgb = parseRgb(theme.elevatedBg);
		const accentRgb = parseRgb(theme.accentPrimary);
		const openBg = elevatedRgb && accentRgb ? mixRgb(elevatedRgb, accentRgb, 0.22) : theme.hoverBg;
		const pillBg = state.wireDockOpen ? openBg : hovered ? theme.hoverBg : theme.elevatedBg;
		const pillBgSeq = bgSgr(pillBg);
		const glowFg = theme.mode === "dark" ? "rgb(255,255,255)" : "rgb(15,18,24)";
		const styledLabel = state.wireDockOpen
			? paintFgBold(wireLabel, theme.accentPrimary)
			: hovered
				? paintFgBold(wireLabel, glowFg)
				: paintFg(wireLabel, theme.textPrimary);
		const styledChevron = state.wireDockOpen || hovered
			? paintFgBold(chevron, theme.accentPrimary)
			: paintFg(chevron, theme.accentSecondary);
		const inner = ` ${paintFg(wGlyph, wColor)} ${styledLabel} ${styledChevron} `;
		rightParts.push(`${pillBgSeq}${inner.replaceAll(RESET, `${RESET}${pillBgSeq}`)}${RESET}`);
	}
	if (state.contextTokens !== undefined && state.contextLimit) {
		const pct = Math.min(100, Math.round((state.contextTokens / state.contextLimit) * 100));
		rightParts.push(paintFg(`${compactCount(state.contextTokens)} (${pct}%)`, theme.textMuted));
	}
	rightParts.push(paintFg(`${theme.name}  `, theme.textDim));

	const leftFull = [`  ${modeBadge}`, cwdPart, ...leftCore.slice(1)].join("  ");
	const leftCompact = leftCore.join("  ");
	const rightFull = rightParts.join("  ");
	const rightCompact = `${rightParts.slice(0, -1).join("  ")}  `;

	let line: string;
	if (width - visibleWidth(leftFull) - visibleWidth(rightFull) >= 2) {
		const gap = width - visibleWidth(leftFull) - visibleWidth(rightFull);
		line = `${leftFull}${" ".repeat(gap)}${rightFull}`;
	} else if (width - visibleWidth(leftCompact) - visibleWidth(rightFull) >= 2) {
		const gap = width - visibleWidth(leftCompact) - visibleWidth(rightFull);
		line = `${leftCompact}${" ".repeat(gap)}${rightFull}`;
	} else if (rightCompact.trim() && width - visibleWidth(leftCompact) - visibleWidth(rightCompact) >= 2) {
		const gap = width - visibleWidth(leftCompact) - visibleWidth(rightCompact);
		line = `${leftCompact}${" ".repeat(gap)}${rightCompact}`;
	} else {
		line = clipAnsi(leftFull, width);
	}
	return [paintSurfaceBand(line, width, theme.canvasBg)];
}

/** Quiet key hints (or rotating tip) rendered under the prompt when idle. */
export function renderTui3PromptHint(width: number, theme: Tui3Theme, rotatingTip?: string): string[] {
	if (width < 48) return [];
	if (rotatingTip?.trim()) {
		const tipLine = `  ${paintFg("·", theme.textDim)} ${paintFg(clipAnsi(rotatingTip.trim(), Math.max(12, width - 6)), theme.textMuted)}`;
		return [paintSurfaceBand(tipLine, width, theme.canvasBg)];
	}
	const hint =
		`${paintFg("shift+tab", theme.textPrimary)} ${paintFg("mode", theme.textMuted)}   ` +
		`${paintFg("/theme", theme.textPrimary)} ${paintFg("themes", theme.textMuted)}   ` +
		`${paintFg("/diff", theme.textPrimary)} ${paintFg("changes", theme.textMuted)}   ` +
		`${paintFg("ctrl+k", theme.textPrimary)} ${paintFg("help", theme.textMuted)}  `;
	const pad = Math.max(0, width - visibleWidth(hint));
	return [paintSurfaceBand(`${" ".repeat(pad)}${hint}`, width, theme.canvasBg)];
}

/** Scrolling autocomplete popup rendered above the floating prompt box. */
export function renderTui3AutocompleteMenu(
	menu: NonNullable<ViewState["menu"]>,
	width: number,
	theme: Tui3Theme,
): string[] {
	const total = menu.matches.length;
	if (total === 0) return [];
	const maxVisible = 8;
	const windowStart = Math.min(Math.max(0, menu.selected - (maxVisible - 1)), Math.max(0, total - maxVisible));
	const visible = menu.matches.slice(windowStart, windowStart + maxVisible);
	const out: string[] = [];
	const rail = { char: "▎", fg: theme.accentSecondary, padLeft: 2 };
	const innerW = Math.max(1, width - 8);
	visible.forEach((item, offset) => {
		const idx = windowStart + offset;
		const selected = idx === menu.selected;
		const label =
			menu.kind === "file"
				? `@${menu.mentionDir ? `${menu.mentionDir}/` : ""}${item}`
				: `/${item}`;
		const desc = menu.kind === "file" ? "" : (menu.descriptions.get(item) ?? "");
		const lead = selected ? paintFgBold(label, theme.canvasBg) : paintFg(label, theme.textPrimary);
		const d = desc ? `  ${paintFg(desc, selected ? theme.canvasBg : theme.textMuted)}` : "";
		const bg = selected ? theme.accentPrimary : theme.panelBg;
		out.push(paintCardRow(clipAnsi(`${lead}${d}`, innerW), width, theme.canvasBg, bg, 2, rail));
	});
	if (total > maxVisible) {
		out.push(
			paintCardRow(
				paintFg(`+${total - maxVisible} more (${menu.selected + 1}/${total}) · Tab to complete`, theme.textDim),
				width,
				theme.canvasBg,
				theme.panelBg,
				2,
				rail,
			),
		);
	}
	return out;
}

/** Attachment chip bar + metadata card above the prompt box (compatible with mouse [× remove] hit-test). */
export function renderTui3AttachmentBar(
	attachments: readonly TranscriptAttachment[],
	width: number,
	theme: Tui3Theme,
): string[] {
	if (attachments.length === 0 || width < 12) return [];
	let imgIdx = 0;
	let vidIdx = 0;
	const out: string[] = [];
	const outerW = Math.max(8, width - 4);
	const innerW = Math.max(1, outerW - 4);
	const panelBgSeq = bgSgr(theme.panelBg);

	for (const a of attachments) {
		const isImg = a.kind === "image";
		const num = isImg ? ++imgIdx : ++vidIdx;
		const summary = describeAttachment(a, num);
		const prefix = paintFgBold(summary.label, theme.accentPrimary);
		const removeHandle = paintFgBold("[× remove]", theme.accentError);
		const metaParts = summary.titleParts.slice(1, -1);
		const metaText = metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : "";
		const nameText = ` · ${summary.name}`;
		const middleBudget = Math.max(0, outerW - visibleWidth(summary.label) - visibleWidth("  [× remove]"));
		const middlePlain = clipAnsi(`${metaText}${nameText}`, middleBudget);
		let middleStyled = "";
		if (middlePlain.length > 0) {
			if (middlePlain.length <= metaText.length) {
				middleStyled = paintFg(middlePlain, theme.textSecondary);
			} else {
				const restName = middlePlain.slice(metaText.length);
				middleStyled = `${paintFg(metaText, theme.textSecondary)}${paintFg(restName, theme.textPrimary)}`;
			}
		}
		out.push(paintSurfaceBand(`  ${prefix}${middleStyled}  ${removeHandle}`, width, theme.canvasBg));

		const topBorder = `  ${paintFg(`╭${"─".repeat(outerW - 2)}╮`, theme.accentSuccess)}`;
		out.push(paintSurfaceBand(topBorder, width, theme.canvasBg));
		for (const detail of summary.detailLines) {
			const colonIdx = detail.indexOf(": ");
			const styledDetail =
				colonIdx > 0
					? `${paintFg(detail.slice(0, colonIdx + 1), theme.textMuted)} ${paintFg(detail.slice(colonIdx + 2), theme.textPrimary)}`
					: paintFg(detail, theme.textPrimary);
			const clipped = clipAnsi(styledDetail, innerW);
			const pad = " ".repeat(Math.max(0, innerW - visibleWidth(clipped)));
			const boxRow = `  ${panelBgSeq}${paintFg("│", theme.accentSuccess)} ${clipped}${pad} ${paintFg("│", theme.accentSuccess)}${RESET}`;
			out.push(paintSurfaceBand(boxRow, width, theme.canvasBg));
		}
		const botBorder = `  ${paintFg(`╰${"─".repeat(outerW - 2)}╯`, theme.accentSuccess)}`;
		out.push(paintSurfaceBand(botBorder, width, theme.canvasBg));
	}
	return out;
}

/** TUI3 theme picker with live color swatch previews. */
export function renderTui3ThemePicker(
	picker: ThemePickerView,
	width: number,
	theme: Tui3Theme,
): string[] {
	const out: string[] = [];
	const innerW = Math.max(20, width - 4);
	// Use the same name filter as handleThemePickerKey/Enter so rendered rows and
	// selection stay in sync and "(elevated)" labels never hijack "eva" searches.
	const filtered = filteredThemeNames(picker);
	const header = `  ${paintFgBold("Themes", theme.accentPrimary)} ${paintFg(`(${filtered.length}/${picker.names.length})`, theme.textMuted)}`;
	out.push(paintSurfaceBand(header, width, theme.panelBg));
	if (picker.query !== undefined) {
		out.push(paintSurfaceBand(paintFg(`  ${picker.query || "Search by name…"}`, theme.textMuted), width, theme.panelBg));
	}
	const clampedSel = Math.max(0, Math.min(picker.selected, Math.max(0, filtered.length - 1)));
	const start = Math.max(0, Math.min(clampedSel - 5, Math.max(0, filtered.length - 12)));
	const slice = filtered.slice(start, start + 12);
	slice.forEach((name, idx) => {
		const realIdx = start + idx;
		const selected = realIdx === clampedSel;
		const active = name === picker.current;
		const preview = getTui3Theme(name);
		const swatches =
			paintFg("■", preview.canvasBg) +
			paintFg("■", preview.accentPrimary) +
			paintFg("■", preview.accentSecondary) +
			paintFg("■", preview.accentThinking) +
			paintFg("■", preview.diffAddSign);
		const tag = active ? paintFg(" ● active", theme.accentSuccess) : "";
		const row = `  ${swatches}  ${selected ? paintFgBold(name, theme.accentPrimary) : paintFg(name, theme.textPrimary)}${tag}  ${paintFg(preview.label, theme.textMuted)}`;
		out.push(paintSurfaceBand(clipAnsi(row, innerW), width, selected ? theme.hoverBg : theme.panelBg));
	});
	out.push(paintSurfaceBand(paintFg("  ↑/↓ move · enter apply · type to filter · esc close", theme.textDim), width, theme.panelBg));
	return out.map((l) => fitWidth(l, width));
}

/** Compact clickable Wire peer count chip rendered above the composer when peers exist. */
export function renderTui3WirePresenceBadge(
	agents: Array<{ id: string; hostname: string; status: string; live: string }>,
	width: number,
	theme: Tui3Theme,
	hint = "Alt+P open",
	hovered = false,
): string[] {
	if (agents.length === 0 || width <= 0) return [];
	const online = agents.filter((agent) => agent.status === "online").length;
	const dot = paintFg("●", online > 0 ? theme.accentSuccess : theme.textMuted);
	const glowFg = theme.mode === "dark" ? "rgb(255,255,255)" : "rgb(15,18,24)";
	const pillBgSeq = bgSgr(hovered ? theme.hoverBg : theme.elevatedBg);
	const label = paintFgBold(`peers · ${online} online`, hovered ? glowFg : theme.accentPrimary);
	const chev = paintFgBold("▾", theme.accentPrimary);
	const inner = ` ${dot} ${label} ${chev} `;
	const chip = `${pillBgSeq}${inner.replaceAll(RESET, `${RESET}${pillBgSeq}`)}${RESET}`;
	const meta = paintFg(`  ${hint} · /wire peers`, theme.textMuted);
	return [paintSurfaceBand(clipAnsi(`  ${chip}${meta}`, width), width, theme.canvasBg)];
}

/** Adaptive width for the interactive TUI3 Wire session panel. */
export function tui3WireDockWidth(terminalWidth: number): number {
	return terminalWidth >= 104 ? 38 : 32;
}

function middleTruncate(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (text.length <= maxWidth) return text;
	if (maxWidth <= 5) return `${text.slice(0, Math.max(1, maxWidth - 1))}…`;
	const tail = Math.min(7, Math.floor((maxWidth - 1) / 2));
	const head = Math.max(1, maxWidth - 1 - tail);
	return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function paintWireDockRow(
	content: string,
	width: number,
	railFg: string,
	rowBg: string,
): string {
	const bgSeq = bgSgr(rowBg);
	const innerW = Math.max(1, width - 3);
	const clipped = clipAnsi(content, innerW);
	const inner = `${bgSeq}${clipped.replaceAll(RESET, `${RESET}${bgSeq}`)}`;
	const pad = " ".repeat(Math.max(0, innerW - visibleWidth(clipped)));
	return `${bgSeq}${paintFg("▎", railFg)}${bgSeq} ${inner}${pad} ${RESET}`;
}

export interface Tui3WireDockOptions {
	width: number;
	maxRows?: number;
	theme: Tui3Theme;
	hoveredPeerId?: string | null;
	activeTarget?: string | null;
}

/** Interactive right-hand Wire session panel for TUI3 with click-to-message row mapping. */
export function renderTui3WireDock(
	agents: Array<{
		id: string;
		hostname: string;
		client?: string;
		status: string;
		live: string;
		publicKey?: string;
	}>,
	options: Tui3WireDockOptions,
): WireDockLayout {
	const width = Math.max(20, options.width);
	const { theme, hoveredPeerId, activeTarget } = options;
	const innerW = Math.max(1, width - 3);
	const ordered = orderWireDockAgents(agents);
	const online = ordered.filter((agent) => agent.status === "online").length;
	const lines: string[] = [];
	const peerRows: WireDockPeerRow[] = [];

	const titleLeft =
		`${paintFgBold("WIRE SESSIONS", theme.accentPrimary)} ` +
		paintFg(`· ${online} online`, online > 0 ? theme.accentSuccess : theme.textMuted);
	const closeGlyph = paintFg("×", theme.textMuted);
	const headerGap = Math.max(1, innerW - visibleWidth(titleLeft) - 1);
	const headerText = `${clipAnsi(titleLeft, Math.max(1, innerW - 2))}${" ".repeat(headerGap)}${closeGlyph}`;
	lines.push(paintWireDockRow(headerText, width, theme.accentPrimary, theme.panelBg));
	lines.push(paintWireDockRow(paintFg("─".repeat(innerW), theme.hairline), width, theme.hairline, theme.panelBg));

	const rowBudget = Math.max(5, options.maxRows ?? 22);
	const bodySlots = Math.max(1, rowBudget - 4);
	if (ordered.length === 0) {
		lines.push(paintWireDockRow(paintFg("No live sessions found", theme.textMuted), width, theme.hairline, theme.panelBg));
		if (bodySlots >= 2) {
			lines.push(paintWireDockRow(paintFg("Open another session to join", theme.textDim), width, theme.hairline, theme.panelBg));
		}
	} else {
		const needsMoreLine = ordered.length > bodySlots;
		const maxVisible = Math.max(1, Math.min(16, needsMoreLine ? bodySlots - 1 : bodySlots));
		const visible = ordered.slice(0, maxVisible);
		for (const agent of visible) {
			const isOnline = agent.status === "online";
			const target = wirePeerTarget(agent);
			const isActive = Boolean(
				activeTarget &&
					(activeTarget === agent.hostname || activeTarget === agent.id || activeTarget === target),
			);
			const isHovered = Boolean(hoveredPeerId && hoveredPeerId === agent.id);
			const rowBg = isActive || isHovered ? theme.hoverBg : theme.panelBg;
			const railFg = isActive
				? theme.accentPrimary
				: isHovered
					? theme.accentSecondary
					: isOnline
						? theme.accentSuccess
						: theme.textDim;

			const live = agent.live || "";
			let tagText = "› msg";
			let tagColor = isHovered ? theme.accentPrimary : theme.textMuted;
			if (!isOnline) {
				tagText = "away";
				tagColor = theme.textDim;
			} else if (live === "thinking") {
				tagText = "thinking";
				tagColor = theme.accentThinking;
			} else if (live.startsWith("tool:")) {
				tagText = live.slice(5).slice(0, 8) || "tool";
				tagColor = theme.accentWarning;
			} else if (isActive) {
				tagText = "active";
				tagColor = theme.accentPrimary;
			}

			const name = wirePeerName(agent);
			const client = agent.client || "wire";
			const showClient =
				client !== "wire" && !name.toLowerCase().startsWith(client.toLowerCase());
			const dot = isOnline
				? paintFg("●", theme.accentSuccess)
				: paintFg("○", theme.textDim);
			const nameBudget = Math.max(6, innerW - 2 - tagText.length - 1);
			let labelStyled: string;
			if (showClient && name.length + client.length + 3 <= nameBudget) {
				const primary = isActive
					? paintFgBold(name, theme.accentPrimary)
					: paintFg(name, isOnline ? theme.textPrimary : theme.textMuted);
				labelStyled = `${primary}${paintFg(` · ${client}`, theme.textMuted)}`;
			} else {
				const shown = middleTruncate(name, nameBudget);
				labelStyled = isActive
					? paintFgBold(shown, theme.accentPrimary)
					: paintFg(shown, isOnline ? theme.textPrimary : theme.textMuted);
			}
			const leftPart = `${dot} ${labelStyled}`;
			const tagStyled = isActive ? paintFgBold(tagText, tagColor) : paintFg(tagText, tagColor);
			const gap = Math.max(1, innerW - visibleWidth(leftPart) - visibleWidth(tagStyled));
			peerRows.push({
				offset: lines.length,
				id: agent.id,
				hostname: agent.hostname,
				target,
			});
			lines.push(paintWireDockRow(`${leftPart}${" ".repeat(gap)}${tagStyled}`, width, railFg, rowBg));
		}
		if (visible.length < ordered.length) {
			lines.push(
				paintWireDockRow(
					paintFg(`+${ordered.length - visible.length} more · /wire`, theme.textDim),
					width,
					theme.hairline,
					theme.panelBg,
				),
			);
		}
	}

	lines.push(paintWireDockRow(paintFg("─".repeat(innerW), theme.hairline), width, theme.hairline, theme.panelBg));
	const footerHint = ordered.length > 0 ? "click session to msg · alt+p" : "alt+p close · /wire discover";
	lines.push(paintWireDockRow(paintFg(footerHint, theme.textMuted), width, theme.hairline, theme.panelBg));
	return { lines, peerRows };
}

/** Compose the TUI3 right-edge Wire panel onto full-screen rows without leaving unpainted seams. */
export function composeTui3RightWireDock(
	screenRows: string[],
	dockLines: string[],
	width: number,
	dockWidth: number,
	startRow: number,
	endRow: number,
	theme: Tui3Theme,
): string[] {
	const actualDockWidth = Math.min(dockWidth, Math.max(4, width - 4));
	const leftWidth = Math.max(0, width - actualDockWidth - 1);
	if (leftWidth === 0 || dockLines.length === 0) return screenRows;
	const seam = `${bgSgr(theme.canvasBg)} ${RESET}`;
	return screenRows.map((line, idx) => {
		if (idx < startRow || idx >= endRow) return line;
		const dockIdx = idx - startRow;
		if (dockIdx >= dockLines.length) return line;
		return `${fitWidth(line, leftWidth)}${seam}${fitWidth(dockLines[dockIdx]!, actualDockWidth)}`;
	});
}

/** Subtle turn closing signature (`● Nakata · model · 1.8s`). */
export function renderTui3ClosedSummary(
	_row: Pick<TranscriptRow, "id"> | null,
	summary: ViewState["turnSummary"],
	width: number,
	theme: Tui3Theme,
	modelName?: string,
): string[] {
	if (!summary) return [];
	const parts: string[] = [];
	if (modelName) parts.push(modelName);
	if (summary.elapsedMs !== undefined && summary.elapsedMs >= 100) {
		parts.push(summary.elapsedMs < 1000 ? `${summary.elapsedMs}ms` : `${(summary.elapsedMs / 1000).toFixed(1)}s`);
	}
	if (summary.tokens && (summary.tokens.input > 0 || summary.tokens.output > 0)) {
		parts.push(`${compactCount(summary.tokens.input)} in / ${compactCount(summary.tokens.output)} out`);
	}
	const errored = summary.tone === "error";
	const glyph = paintFg("●", errored ? theme.accentError : theme.accentPrimary);
	const label = paintFg(errored ? summary.label : "Nakata", errored ? theme.accentError : theme.textPrimary);
	const meta = parts.length > 0 ? paintFg(` · ${parts.join(" · ")}`, theme.textMuted) : "";
	return [paintSurfaceBand(`     ${glyph} ${label}${meta}`, width, theme.canvasBg)];
}
