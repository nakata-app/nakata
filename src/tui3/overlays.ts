import { homedir } from "node:os";
import type { QuestionState } from "../tui2/question-state.ts";
import { sessionAge } from "../tui2/session-format.ts";
import type { PermissionPrompt } from "../tui2/shared/types.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import { shellPreviewExpired } from "../tui2/tool-overlay.ts";
import type { SessionConflictView, ToolOverlayView } from "../tui2/view-state.ts";
import {
	bgSgr,
	clipAnsi,
	composeSurfaceSpans,
	paintCardRow,
	paintFg,
	paintFgBold,
	RESET,
	type StyledSpan,
	sanitizeSurfaceText,
	visibleWidth,
	wrapStyledSpans,
} from "./ansi-compose.ts";
import {
	buildContextToolDiff,
	detectDiffLanguage,
	highlightBlockToSpanLines,
	renderTui3InlineDiff,
	resolveRandomDiffMode,
} from "./diff-engine.ts";
import { renderTui3InlineMarkdown, renderTui3Markdown } from "./markdown.ts";
import type { Tui3Theme } from "./theme.ts";

const MAX_OVERLAY_OUTPUT_CHARS = 4_000;
const SHELL_RAIL_MAX_COMMAND_LINES = 1;
const EDIT_TOOL_NAMES = new Set([
	"Edit",
	"Write",
	"MultiEdit",
	"NotebookEdit",
	"ApplyPatch",
	"apply_patch",
]);

function cardInnerWidth(width: number, marginX = 2, padLeft = 2): number {
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((width - 4) / 2)));
	const cardW = Math.max(1, width - padOuter * 2);
	return Math.max(1, cardW - 1 - padLeft - 1);
}

function alignRow(left: string, right: string, maxWidth: number): string {
	if (!right) return clipAnsi(left, maxWidth);
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	const gap = maxWidth - leftW - rightW;
	if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
	if (rightW + 3 < maxWidth) {
		const clippedLeft = clipAnsi(left, maxWidth - rightW - 2);
		const pad = Math.max(2, maxWidth - visibleWidth(clippedLeft) - rightW);
		return `${clippedLeft}${" ".repeat(pad)}${right}`;
	}
	return clipAnsi(left, maxWidth);
}

function shortenHome(path: string): string {
	const home = homedir();
	if (!home) return path;
	if (path === home) return "~";
	return path.split(`${home}/`).join("~/");
}

function sanitizeLine(raw: string): string {
	return sanitizeSurfaceText(raw);
}

function headAndTailWindow(lines: string[], limit: number, theme: Tui3Theme): string[] {
	if (lines.length <= limit) return lines;
	if (limit <= 0) return [];
	if (limit === 1) {
		return [paintFg(`… ${lines.length} lines omitted; tail follows …`, theme.accentWarning)];
	}
	const visible = Math.max(0, limit - 1);
	const head = Math.ceil(visible / 2);
	const tail = Math.floor(visible / 2);
	return [
		...lines.slice(0, head),
		paintFg(`… ${lines.length - visible} lines omitted; tail follows …`, theme.accentWarning),
		...(tail > 0 ? lines.slice(-tail) : []),
	];
}

function wrapPlain(text: string, width: number): string[] {
	const safeW = Math.max(1, width);
	const out: string[] = [];
	for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
		const clean = sanitizeLine(rawLine);
		if (!clean) {
			out.push("");
			continue;
		}
		for (let i = 0; i < clean.length; ) {
			let end = Math.min(clean.length, i + safeW);
			// Never split a surrogate pair across two chunks: a UTF-16 slice
			// would leave the high surrogate at the end and the low surrogate at
			// the start of the next row, rendering broken glyphs.
			if (end < clean.length) {
				const last = clean.charCodeAt(end - 1);
				if (last >= 0xd800 && last <= 0xdbff) end -= 1;
			}
			// Width 1 cannot fit the pair: keep it whole (one column over) instead
			// of emitting two broken halves.
			if (end <= i) end = Math.min(clean.length, i + 2);
			out.push(clean.slice(i, end));
			i = end;
		}
	}
	return out.length > 0 ? out : [""];
}

function renderCodeSurfaceLines(
	lines: readonly string[],
	lang: string | undefined,
	innerW: number,
	theme: Tui3Theme,
	prefixFirst?: { text: string; fg: string },
	fallbackFg = theme.textPrimary,
): string[] {
	const prefixW = prefixFirst ? visibleWidth(prefixFirst.text) : 0;
	const padCols = 1;
	const textBudget = Math.max(1, innerW - padCols * 2 - prefixW);
	const wrappedPlain: Array<{ text: string; isFirstOfBlock: boolean }> = [];
	let firstDone = false;
	for (const raw of lines) {
		const chunks = wrapPlain(raw, textBudget);
		for (const chunk of chunks) {
			wrappedPlain.push({ text: chunk, isFirstOfBlock: !firstDone });
			firstDone = true;
		}
	}
	const highlighted = highlightBlockToSpanLines(
		wrappedPlain.map((w) => w.text),
		lang,
		theme,
		fallbackFg,
	);
	return highlighted.map((spans, idx) => {
		const rowSpans: StyledSpan[] = [{ text: " ".repeat(padCols), bg: theme.codeBg }];
		if (prefixFirst) {
			rowSpans.push(
				wrappedPlain[idx]?.isFirstOfBlock
					? { text: prefixFirst.text, fg: prefixFirst.fg, bg: theme.codeBg, bold: true }
					: { text: " ".repeat(prefixW), bg: theme.codeBg },
			);
		}
		for (const s of spans) {
			rowSpans.push({ ...s, bg: s.bg ?? theme.codeBg });
		}
		return composeSurfaceSpans(rowSpans, theme.codeBg, innerW);
	});
}

function formatScalarValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (value === null) return "null";
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		return null;
	}
	return null;
}

function renderPermissionPayloadLines(
	p: PermissionPrompt,
	innerW: number,
	theme: Tui3Theme,
): string[] {
	const parsed = tryParseJsonObject(p.detail);
	const isBash = p.toolName === "Bash" || p.toolName === "Shell";
	const isEdit = EDIT_TOOL_NAMES.has(p.toolName);

	if (parsed) {
		const out: string[] = [];
		// Bash / Shell structured payload: optional description + highlighted command + extra metadata.
		if (typeof parsed.command === "string") {
			if (typeof parsed.description === "string" && parsed.description.trim()) {
				for (const ln of wrapLine(paintFg(sanitizeLine(parsed.description.trim()), theme.textMuted), innerW)) {
					out.push(ln);
				}
			}
			const cmdLines = parsed.command.replace(/\r\n/g, "\n").split("\n");
			out.push(
				...renderCodeSurfaceLines(cmdLines, "bash", innerW, theme, {
					text: "$ ",
					fg: theme.accentSecondary,
				}),
			);
			const extras = Object.entries(parsed).filter(
				([k, v]) => k !== "command" && k !== "description" && v !== undefined && v !== "",
			);
			for (const [k, v] of extras) {
				const val = sanitizeLine(formatScalarValue(v));
				const line = `${paintFg(`${k}:`, theme.textMuted)} ${paintFg(val, theme.textSecondary)}`;
				out.push(...wrapLine(line, innerW));
			}
			return out;
		}

		// Edit / Write / Patch structured payload: crisp target path + diff/content preview.
		const targetPath =
			typeof parsed.file_path === "string"
				? parsed.file_path
				: typeof parsed.path === "string"
					? parsed.path
					: undefined;
		if (isEdit && targetPath) {
			const header = `${paintFg("path", theme.textMuted)}  ${paintFg(sanitizeLine(targetPath), theme.accentSecondary)}`;
			out.push(...wrapLine(header, innerW));
			const lang = detectDiffLanguage(targetPath);
			const contextDiff = buildContextToolDiff(p.toolName, parsed);
			if (contextDiff && p.toolName !== "Write") {
				const mode = resolveRandomDiffMode(`perm:${targetPath}:${contextDiff.length}`);
				out.push(...renderTui3InlineDiff(contextDiff, targetPath, innerW, theme, false, mode));
			} else if (typeof parsed.old_string === "string" && typeof parsed.new_string === "string") {
				const oldLines = parsed.old_string.replace(/\r\n/g, "\n").split("\n");
				const newLines = parsed.new_string.replace(/\r\n/g, "\n").split("\n");
				for (const ln of oldLines) {
					out.push(
						composeSurfaceSpans(
							[
								{ text: " - ", fg: theme.diffDelSign, bg: theme.diffDelLineBg, bold: true },
								{ text: sanitizeLine(ln), fg: theme.textPrimary, bg: theme.diffDelLineBg },
							],
							theme.diffDelLineBg,
							innerW,
						),
					);
				}
				for (const ln of newLines) {
					out.push(
						composeSurfaceSpans(
							[
								{ text: " + ", fg: theme.diffAddSign, bg: theme.diffAddLineBg, bold: true },
								{ text: sanitizeLine(ln), fg: theme.textPrimary, bg: theme.diffAddLineBg },
							],
							theme.diffAddLineBg,
							innerW,
						),
					);
				}
			} else if (typeof parsed.content === "string") {
				const contentLines = parsed.content.replace(/\r\n/g, "\n").split("\n");
				out.push(...renderCodeSurfaceLines(contentLines, lang, innerW, theme));
			}
			const skip = new Set(["file_path", "path", "old_string", "new_string", "content", "edits"]);
			for (const [k, v] of Object.entries(parsed)) {
				if (skip.has(k) || v === undefined || v === "") continue;
				const line = `${paintFg(`${k}:`, theme.textMuted)} ${paintFg(sanitizeLine(formatScalarValue(v)), theme.textSecondary)}`;
				out.push(...wrapLine(line, innerW));
			}
			return out;
		}

		// Generic JSON object payload: clean key/value rows.
		const entries = Object.entries(parsed).filter(([, v]) => v !== undefined);
		if (entries.length > 0) {
			for (const [k, v] of entries) {
				const rawVal = formatScalarValue(v).replace(/\r\n/g, "\n");
				const valLines = rawVal.split("\n");
				if (valLines.length === 1 && valLines[0]!.length <= Math.max(24, innerW - k.length - 4)) {
					const row = `${paintFg(k, theme.textMuted)}  ${paintFg(sanitizeLine(valLines[0]!), theme.textPrimary)}`;
					out.push(...wrapLine(row, innerW));
				} else {
					out.push(paintFg(`${k}:`, theme.textMuted));
					out.push(...renderCodeSurfaceLines(valLines, undefined, innerW, theme));
				}
			}
			return out;
		}
	}

	// Raw text or omitted-tail serialized detail: keep every head/tail line intact.
	const rawLines = p.detail.replace(/\r\n/g, "\n").split("\n");
	if (isBash) {
		return renderCodeSurfaceLines(rawLines, "bash", innerW, theme, {
			text: "$ ",
			fg: theme.accentSecondary,
		});
	}
	return renderCodeSurfaceLines(rawLines, undefined, innerW, theme);
}

/**
 * Native TUI3 permission approval card (`Allow once` / `Always allow` / `Deny`).
 * Uses the active theme's surface hierarchy (`canvasBg` → `panelBg` → `codeBg` / `hoverBg`),
 * syntax-highlighted command preview, semantic action rails, and tail-preserving windowing.
 */
export function renderTui3Permission(
	p: PermissionPrompt,
	width: number,
	theme: Tui3Theme,
	selected = 0,
	maxHeight = Number.POSITIVE_INFINITY,
): string[] {
	if (width <= 6) return [];
	const innerW = cardInnerWidth(width);
	const clampedSel = Math.max(0, Math.min(2, selected));
	const baseRail = { char: "▎", fg: theme.accentWarning, padLeft: 2 };
	const quietRail = { char: "▎", fg: theme.hairline, padLeft: 2 };

	const headerLeft =
		`${paintFgBold("●", theme.accentWarning)} ` +
		`${paintFgBold("Permission", theme.textPrimary)} ` +
		`${paintFg("·", theme.textDim)} ` +
		`${paintFgBold(p.toolName, theme.accentPrimary)}`;
	const headerRight = width >= 44 ? paintFg("esc deny", theme.textDim) : "";
	const headerRow = paintCardRow(
		alignRow(headerLeft, headerRight, innerW),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		baseRail,
	);
	const dividerRow = paintCardRow(
		paintFg("─".repeat(innerW), theme.hairline),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		quietRail,
	);

	const actions: ReadonlyArray<{
		num: string;
		key: string;
		label: string;
		desc: string;
		accent: string;
	}> = [
		{
			num: "1",
			key: "y",
			label: "Allow once",
			desc: "run this call only",
			accent: theme.accentSuccess,
		},
		{
			num: "2",
			key: "a",
			label: "Always allow",
			desc: `don't ask again for ${p.toolName}`,
			accent: theme.accentPrimary,
		},
		{
			num: "3",
			key: "n",
			label: "Deny",
			desc: "cancel this call",
			accent: theme.accentError,
		},
	];

	const actionRows = actions.map((act, idx) => {
		const isSel = idx === clampedSel;
		const caret = isSel ? paintFgBold("❯", act.accent) : " ";
		const numTag = isSel ? paintFgBold(`[${act.num}]`, act.accent) : paintFg(`[${act.num}]`, theme.textDim);
		const label = isSel ? paintFgBold(act.label, theme.textPrimary) : paintFg(act.label, theme.textSecondary);
		const desc = width >= 54 ? `  ${paintFg(act.desc, isSel ? theme.textSecondary : theme.textDim)}` : "";
		const shortcut = width >= 38 ? paintFg(act.key, isSel ? act.accent : theme.textDim) : "";
		const content = alignRow(`${caret} ${numTag} ${label}${desc}`, shortcut, innerW);
		return paintCardRow(
			content,
			width,
			theme.canvasBg,
			isSel ? theme.hoverBg : theme.panelBg,
			2,
			isSel ? { char: "▎", fg: act.accent, padLeft: 2 } : quietRail,
		);
	});

	const footerRow = paintCardRow(
		clipAnsi(
			`${paintFg("↑/↓", theme.textMuted)} ${paintFg("select", theme.textDim)}  ` +
				`${paintFg("enter", theme.textMuted)} ${paintFg("confirm", theme.textDim)}  ` +
				`${paintFg("1-3 / y·a·n", theme.textMuted)} ${paintFg("quick", theme.textDim)}  ` +
				`${paintFg("esc", theme.textMuted)} ${paintFg("deny", theme.textDim)}`,
			innerW,
		),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		quietRail,
	);
	const padRow = paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, quietRail);

	const payloadLines = renderPermissionPayloadLines(p, innerW, theme);
	const budget = Number.isFinite(maxHeight) ? Math.max(1, Math.floor(maxHeight)) : Number.POSITIVE_INFINITY;
	const includeOuterPads = !Number.isFinite(budget) || budget >= 11;
	const includeFooter = !Number.isFinite(budget) || budget >= 8;
	const includeDividers = !Number.isFinite(budget) || budget >= 9;

	const fixedCount =
		1 + // header
		actionRows.length +
		(includeOuterPads ? 2 : 0) +
		(includeDividers ? 2 : 0) +
		(includeFooter ? 1 : 0);
	const payloadBudget = Number.isFinite(budget) ? Math.max(1, budget - fixedCount) : payloadLines.length;
	const windowedPayload = headAndTailWindow(payloadLines, payloadBudget, theme).map((ln) =>
		paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, baseRail),
	);

	const out: string[] = [];
	if (includeOuterPads) out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, baseRail));
	out.push(headerRow);
	if (includeDividers) out.push(dividerRow);
	out.push(...windowedPayload);
	if (includeDividers) out.push(dividerRow);
	out.push(...actionRows);
	if (includeFooter) out.push(footerRow);
	if (includeOuterPads) out.push(padRow);
	return Number.isFinite(budget) ? out.slice(0, budget) : out;
}

/**
 * Native TUI3 concurrent-session conflict card (`Fork & continue` / `Attach anyway` / `Cancel`).
 * Matches the `renderTui3Permission` card hierarchy (`canvasBg` → `panelBg` → `codeBg` / `hoverBg`),
 * semantic left `▎` rails, right-aligned quick keys, and narrow-screen safe alignment.
 */
export function renderTui3SessionConflict(
	c: SessionConflictView,
	width: number,
	theme: Tui3Theme,
	maxHeight = Number.POSITIVE_INFINITY,
): string[] {
	if (width <= 6) return [];
	const innerW = cardInnerWidth(width);
	const clampedSel = Math.max(0, Math.min(2, c.selected));
	const baseRail = { char: "▎", fg: theme.accentWarning, padLeft: 2 };
	const quietRail = { char: "▎", fg: theme.hairline, padLeft: 2 };

	const seqPrefix = c.seq != null ? `#${c.seq} · ` : "";
	const shortId = c.id.slice(0, 8);
	const sessionTag = `${seqPrefix}${shortId}`;
	const cleanLabel = sanitizeLine(c.label.replace(/\s+/g, " ").trim());
	const ttyTag = c.holderTty ? ` (${sanitizeLine(c.holderTty)})` : "";
	const ageTag =
		c.holderStartedAt !== undefined
			? ` · active ${sessionAge(Math.min(c.holderStartedAt, Date.now()))}`
			: "";

	const headerLeft =
		`${paintFgBold("●", theme.accentWarning)} ` +
		`${paintFgBold("Session already open", theme.textPrimary)} ` +
		`${paintFg("·", theme.textDim)} ` +
		`${paintFgBold(sessionTag, theme.accentPrimary)}`;
	const headerRight = width >= 48 ? paintFg("esc cancel", theme.textDim) : "";
	const headerRow = paintCardRow(
		alignRow(headerLeft, headerRight, innerW),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		baseRail,
	);
	const dividerRow = paintCardRow(
		paintFg("─".repeat(innerW), theme.hairline),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		quietRail,
	);

	// Recessed `codeBg` session details card + calm guidance line.
	const contextLines: string[] = [];
	if (cleanLabel) {
		contextLines.push(
			composeSurfaceSpans(
				[
					{ text: " ", bg: theme.codeBg },
					{ text: "session", fg: theme.textMuted, bg: theme.codeBg },
					{ text: "  ", bg: theme.codeBg },
					{ text: cleanLabel, fg: theme.textPrimary, bg: theme.codeBg, bold: true },
				],
				theme.codeBg,
				innerW,
			),
		);
	}
	const holderSpans: StyledSpan[] = [
		{ text: " ", bg: theme.codeBg },
		{ text: "active ", fg: theme.textMuted, bg: theme.codeBg },
		{ text: "  ", bg: theme.codeBg },
		{ text: `PID ${c.holderPid}`, fg: theme.accentSecondary, bg: theme.codeBg, bold: true },
	];
	if (ttyTag) {
		holderSpans.push({ text: ttyTag, fg: theme.textSecondary, bg: theme.codeBg });
	}
	if (ageTag) {
		holderSpans.push({ text: ageTag, fg: theme.textMuted, bg: theme.codeBg });
	}
	contextLines.push(composeSurfaceSpans(holderSpans, theme.codeBg, innerW));
	for (const ln of wrapLine(
		paintFg(
			"Writing to the same conversation from two places can mix turns. Fork an independent copy?",
			theme.textMuted,
		),
		innerW,
	)) {
		contextLines.push(ln);
	}

	const actions: ReadonlyArray<{
		num: string;
		key: string;
		label: string;
		desc: string;
		accent: string;
	}> = [
		{
			num: "1",
			key: "f",
			label: "Fork & continue",
			desc: "recommended · independent copy",
			accent: theme.accentSuccess,
		},
		{
			num: "2",
			key: "a",
			label: "Attach anyway",
			desc: "share the same live session",
			accent: theme.accentWarning,
		},
		{
			num: "3",
			key: "n",
			label: "Cancel",
			desc: "stay on current session",
			accent: theme.accentError,
		},
	];

	const actionRows = actions.map((act, idx) => {
		const isSel = idx === clampedSel;
		const caret = isSel ? paintFgBold("❯", act.accent) : " ";
		const numTag = isSel ? paintFgBold(`[${act.num}]`, act.accent) : paintFg(`[${act.num}]`, theme.textDim);
		const label = isSel ? paintFgBold(act.label, theme.textPrimary) : paintFg(act.label, theme.textSecondary);
		const desc = width >= 54 ? `  ${paintFg(act.desc, isSel ? theme.textSecondary : theme.textDim)}` : "";
		const shortcut = width >= 38 ? paintFg(act.key, isSel ? act.accent : theme.textDim) : "";
		const content = alignRow(`${caret} ${numTag} ${label}${desc}`, shortcut, innerW);
		return paintCardRow(
			content,
			width,
			theme.canvasBg,
			isSel ? theme.hoverBg : theme.panelBg,
			2,
			isSel ? { char: "▎", fg: act.accent, padLeft: 2 } : quietRail,
		);
	});

	const footerRow = paintCardRow(
		clipAnsi(
			`${paintFg("↑/↓", theme.textMuted)} ${paintFg("select", theme.textDim)}  ` +
				`${paintFg("enter", theme.textMuted)} ${paintFg("confirm", theme.textDim)}  ` +
				`${paintFg("1-3 / f·a·n", theme.textMuted)} ${paintFg("quick", theme.textDim)}  ` +
				`${paintFg("esc", theme.textMuted)} ${paintFg("cancel", theme.textDim)}`,
			innerW,
		),
		width,
		theme.canvasBg,
		theme.panelBg,
		2,
		quietRail,
	);
	const padRow = paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, quietRail);

	const budget = Number.isFinite(maxHeight) ? Math.max(1, Math.floor(maxHeight)) : Number.POSITIVE_INFINITY;
	const includeOuterPads = !Number.isFinite(budget) || budget >= 11;
	const includeFooter = !Number.isFinite(budget) || budget >= 8;
	const includeDividers = !Number.isFinite(budget) || budget >= 9;

	const fixedCount =
		1 + // header
		actionRows.length +
		(includeOuterPads ? 2 : 0) +
		(includeDividers ? 2 : 0) +
		(includeFooter ? 1 : 0);
	const contextBudget = Number.isFinite(budget) ? Math.max(1, budget - fixedCount) : contextLines.length;
	const visibleContext = contextLines
		.slice(0, contextBudget)
		.map((ln) => paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, baseRail));

	const out: string[] = [];
	if (includeOuterPads) out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, baseRail));
	out.push(headerRow);
	if (includeDividers) out.push(dividerRow);
	out.push(...visibleContext);
	if (includeDividers) out.push(dividerRow);
	out.push(...actionRows);
	if (includeFooter) out.push(footerRow);
	if (includeOuterPads) out.push(padRow);
	return Number.isFinite(budget) ? out.slice(0, budget) : out;
}

function questionOptionAccent(label: string, theme: Tui3Theme): string {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "allow once" || trimmed === "yes") return theme.accentSuccess;
	if (trimmed === "always allow" || trimmed.startsWith("always allow")) return theme.accentPrimary;
	if (trimmed === "deny" || trimmed === "no" || trimmed === "cancel") return theme.accentError;
	return theme.accentSecondary;
}

/**
 * Native TUI3 AskUserQuestion & ComputerUse approval card.
 * Full-row `hoverBg` selection highlights, theme-native pills on review, and
 * recessed `codeBg` option previews with zero TUI2 double-boxes.
 */
export function renderTui3Question(
	state: QuestionState,
	width: number,
	theme: Tui3Theme,
	maxHeight = Number.POSITIVE_INFINITY,
): string[] {
	if (width <= 6) return [];
	const q = state.prompt;
	const innerW = cardInnerWidth(width);
	const budget = Number.isFinite(maxHeight) ? Math.max(1, Math.floor(maxHeight)) : Number.POSITIVE_INFINITY;
	const leadRail = { char: "▎", fg: theme.accentSecondary, padLeft: 2 };
	const quietRail = { char: "▎", fg: theme.hairline, padLeft: 2 };

	const headerTitle = q.header?.trim() || "Question";
	const headingContent: string[] = [
		clipAnsi(
			`${paintFgBold("●", theme.accentSecondary)} ${paintFgBold(headerTitle, theme.textPrimary)}`,
			innerW,
		),
		...wrapLine(renderTui3InlineMarkdown(q.question, theme, theme.textPrimary), innerW),
	];

	const includeOuterPads = !Number.isFinite(budget) || budget >= 10;
	const includeDivider = !Number.isFinite(budget) || budget >= 7;

	if (state.reviewAnswer) {
		const body: string[] = [];
		if (includeOuterPads) body.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, leadRail));
		for (const h of headingContent) {
			body.push(paintCardRow(h, width, theme.canvasBg, theme.panelBg, 2, leadRail));
		}
		if (includeDivider) {
			body.push(paintCardRow(paintFg("─".repeat(innerW), theme.hairline), width, theme.canvasBg, theme.panelBg, 2, quietRail));
		}
		body.push(paintCardRow(paintFgBold("Review your answer", theme.accentSecondary), width, theme.canvasBg, theme.panelBg, 2, leadRail));
		for (const ans of state.reviewAnswer) {
			for (const ln of wrapLine(`${paintFgBold("✓", theme.accentSuccess)} ${paintFg(ans, theme.textPrimary)}`, innerW)) {
				body.push(paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, quietRail));
			}
		}
		const escPill = `${bgSgr(theme.elevatedBg)}${paintFg(" Esc back ", theme.textSecondary)}${RESET}`;
		const enterPill = `${bgSgr(theme.accentSuccess)}${paintFgBold(" Enter confirm ", theme.canvasBg)}${RESET}`;
		body.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, quietRail));
		body.push(paintCardRow(`${escPill}  ${enterPill}`, width, theme.canvasBg, theme.panelBg, 2, quietRail));
		if (includeOuterPads) body.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, quietRail));
		return Number.isFinite(budget) ? body.slice(0, budget) : body;
	}

	const selectedSet = new Set(state.selected);
	const optionBlocks: string[][] = [];

	q.options.forEach((opt, idx) => {
		const isSel = idx === state.index;
		const accent = questionOptionAccent(opt.label, theme);
		const rail = isSel ? { char: "▎", fg: accent, padLeft: 2 } : quietRail;
		const rowBg = isSel ? theme.hoverBg : theme.panelBg;
		const caret = isSel ? paintFgBold("❯", accent) : " ";
		const num = isSel ? paintFgBold(`${idx + 1}.`, accent) : paintFg(`${idx + 1}.`, theme.textDim);
		const check = q.multiSelect
			? ` ${selectedSet.has(idx) ? paintFgBold("[✓]", theme.accentSuccess) : paintFg("[ ]", theme.textDim)}`
			: "";
		const labelStyled = isSel ? paintFgBold(opt.label, theme.textPrimary) : paintFg(opt.label, theme.textSecondary);
		const descStyled = opt.description
			? `  ${paintFg(opt.description, isSel ? theme.textSecondary : theme.textMuted)}`
			: "";
		const wrapped = wrapLine(`${caret} ${num}${check} ${labelStyled}${descStyled}`, innerW);
		optionBlocks.push(
			wrapped.map((ln) => paintCardRow(ln, width, theme.canvasBg, rowBg, 2, rail)),
		);
	});

	if (q.allowFreeText !== false) {
		const freeIdx = q.options.length;
		const isSel = state.index === freeIdx;
		const rail = isSel ? { char: "▎", fg: theme.accentSecondary, padLeft: 2 } : quietRail;
		const rowBg = isSel ? theme.hoverBg : theme.panelBg;
		const caret = isSel ? paintFgBold("❯", theme.accentSecondary) : " ";
		const label = isSel
			? paintFgBold("Type your own answer", theme.textPrimary)
			: paintFg("Type your own answer", theme.textMuted);
		const typed = state.freeText ? `  ${paintFg(state.freeText, theme.accentPrimary)}` : "";
		const wrapped = wrapLine(`${caret} ${label}${typed}`, innerW);
		optionBlocks.push(
			wrapped.map((ln) => paintCardRow(ln, width, theme.canvasBg, rowBg, 2, rail)),
		);
	}

	const hintText =
		q.allowFreeText === false
			? q.multiSelect
				? "↑/↓ move · space toggle · enter confirm · esc cancel"
				: "↑/↓ move · enter choose · esc cancel"
			: q.multiSelect
				? "↑/↓ move · space toggle · type custom · enter confirm · esc cancel"
				: "↑/↓ move · type custom · enter choose · esc cancel";
	const hintRows = wrapLine(paintFg(hintText, theme.textDim), innerW).map((ln) =>
		paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, quietRail),
	);

	const headingRows = headingContent.map((ln) => paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, leadRail));
	if (includeDivider) {
		headingRows.push(
			paintCardRow(paintFg("─".repeat(innerW), theme.hairline), width, theme.canvasBg, theme.panelBg, 2, quietRail),
		);
	}

	if (Number.isFinite(budget)) {
		const maxHeading = Math.max(2, budget - hintRows.length - 1 - (includeOuterPads ? 2 : 0));
		if (headingRows.length > maxHeading) {
			headingRows.splice(
				maxHeading - 1,
				headingRows.length,
				paintCardRow(paintFg("…", theme.textDim), width, theme.canvasBg, theme.panelBg, 2, quietRail),
			);
		}
	}

	const allOptionRows = optionBlocks.flat();
	const outerPadCount = includeOuterPads ? 2 : 0;
	let visibleOptions = allOptionRows;
	if (Number.isFinite(budget) && headingRows.length + allOptionRows.length + hintRows.length + outerPadCount > budget) {
		const bodyBudget = Math.max(1, budget - headingRows.length - hintRows.length - outerPadCount);
		const markerBudget = bodyBudget >= 3 ? 2 : 0;
		const visibleBudget = Math.max(1, bodyBudget - markerBudget);
		const selectedBlock = Math.max(0, Math.min(state.index, optionBlocks.length - 1));
		const selectedStart = optionBlocks.slice(0, selectedBlock).reduce((sum, b) => sum + b.length, 0);
		const selectedLen = optionBlocks[selectedBlock]?.length ?? 1;
		const idealStart =
			selectedLen > visibleBudget
				? selectedStart
				: selectedStart - Math.floor((visibleBudget - selectedLen) / 2);
		const start = Math.max(0, Math.min(idealStart, Math.max(0, allOptionRows.length - visibleBudget)));
		const end = Math.min(allOptionRows.length, start + visibleBudget);
		const windowed: string[] = [];
		if (markerBudget > 0 && start > 0) {
			windowed.push(paintCardRow(paintFg(`↑ ${start} more`, theme.textDim), width, theme.canvasBg, theme.panelBg, 2, quietRail));
		}
		windowed.push(...allOptionRows.slice(start, end));
		if (markerBudget > 0 && end < allOptionRows.length) {
			windowed.push(
				paintCardRow(paintFg(`↓ ${allOptionRows.length - end} more`, theme.textDim), width, theme.canvasBg, theme.panelBg, 2, quietRail),
			);
		}
		visibleOptions = windowed;
	}

	const out: string[] = [];
	if (includeOuterPads) out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, leadRail));
	out.push(...headingRows);
	out.push(...visibleOptions);

	const preview = q.options[state.index]?.preview;
	const remainingForPreview = Number.isFinite(budget)
		? budget - out.length - hintRows.length - (includeOuterPads ? 1 : 0)
		: Number.POSITIVE_INFINITY;
	if (preview && remainingForPreview >= 2) {
		const previewInner = Math.max(1, innerW - 2);
		const previewTheme: Tui3Theme = { ...theme, canvasBg: theme.codeBg };
		const previewRendered = renderTui3Markdown(preview, previewInner, previewTheme);
		out.push(paintCardRow(paintFg("─".repeat(innerW), theme.hairline), width, theme.canvasBg, theme.panelBg, 2, quietRail));
		const cap = Number.isFinite(remainingForPreview)
			? Math.max(1, remainingForPreview - 1)
			: previewRendered.length;
		for (const ln of previewRendered.slice(0, cap)) {
			out.push(paintCardRow(ln, width, theme.canvasBg, theme.codeBg, 2, quietRail));
		}
	}

	out.push(...hintRows);
	if (includeOuterPads) out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, quietRail));
	return Number.isFinite(budget) ? out.slice(0, budget) : out;
}

function liveToolElapsed(entry: ToolOverlayView["entries"][number], nowMs: number): string {
	if (entry.status !== "live" || entry.startedAt === undefined) return "";
	const elapsed = Math.max(0, nowMs - entry.startedAt);
	return elapsed < 60_000
		? `${Math.floor(elapsed / 1000)}s`
		: `${Math.floor(elapsed / 60_000)}:${String(Math.floor((elapsed % 60_000) / 1000)).padStart(2, "0")}`;
}

function liveToolSilence(entry: ToolOverlayView["entries"][number], nowMs: number): string {
	if (entry.status !== "live" || entry.startedAt === undefined) return "";
	const quietSince = entry.lastOutputAt ?? entry.startedAt;
	const quietMs = Math.max(0, nowMs - quietSince);
	if (quietMs < 15_000) return "";
	const label =
		quietMs < 60_000
			? `${Math.floor(quietMs / 1000)}s`
			: `${Math.floor(quietMs / 60_000)}:${String(Math.floor((quietMs % 60_000) / 1000)).padStart(2, "0")}`;
	return `no output for ${label}`;
}

function isPinnedCdCommand(preview: string): boolean {
	return /(?:^|[&;|]\s*)(?:cd|pushd)(?:\s|$)/.test(preview.trim());
}

function pinnedCdTarget(preview: string): string {
	const m = /(?:^|[&;|]\s*)(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s&;|]+)/.exec(preview.trim());
	return m ? m[1]!.replace(/^['"]|['"]$/g, "") : "";
}

function overlayOutputTail(output: string): string[] {
	if (!output) return [];
	const tail = output.slice(-MAX_OVERLAY_OUTPUT_CHARS);
	return tail
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => sanitizeLine(line));
}

function outputLineFg(line: string, theme: Tui3Theme): string {
	if (/\b(?:error|failed|exception|fatal|panic|errno)\b/i.test(line)) return theme.accentError;
	if (/\b(?:warn(?:ing)?|deprecated)\b/i.test(line)) return theme.accentWarning;
	return theme.textSecondary;
}

/**
 * Native TUI3 live shell command rail for `cd`/`pushd` Bash commands.
 * Floating `panelBg` card with `accentSecondary` left rail and syntax-highlighted
 * command on `codeBg` — replaces legacy TUI2 hardcoded `rgb(68,68,76)` bands.
 */
export function renderTui3ShellCommandRail(
	overlay: ToolOverlayView | undefined,
	width: number,
	theme: Tui3Theme,
	nowMs = Date.now(),
): string[] {
	if (width <= 6) return [];
	const entry = [...(overlay?.entries ?? [])]
		.reverse()
		.find((candidate) => candidate.status === "live" && candidate.name === "Bash");
	if (!entry || shellPreviewExpired(overlay, entry.startedAt, nowMs)) return [];
	const preview = entry.preview?.trim();
	if (!preview || !isPinnedCdCommand(preview.split("\n")[0] ?? "")) return [];

	const innerW = cardInnerWidth(width);
	const rail = { char: "▎", fg: theme.accentSecondary, padLeft: 2 };
	const target = shortenHome(pinnedCdTarget(preview));
	const elapsed = liveToolElapsed(entry, nowMs);
	const headLeft =
		`${paintFgBold("⠿", theme.accentSecondary)} ` +
		`${paintFgBold("Bash", theme.accentPrimary)}` +
		(target ? ` ${paintFg(target, theme.accentSecondary)}` : "");
	const headRight = paintFg(`running${elapsed ? ` · ${elapsed}` : ""}`, theme.textMuted);

	const cmdLines = preview.replace(/\r\n/g, "\n").split("\n").map((l) => shortenHome(sanitizeLine(l)));
	const shownCmd = cmdLines.slice(0, SHELL_RAIL_MAX_COMMAND_LINES);
	const extraCount = cmdLines.length - shownCmd.length;
	const cmdRendered = renderCodeSurfaceLines(
		shownCmd.map((l, idx) =>
			idx === shownCmd.length - 1 && extraCount > 0 ? `${l}  +${extraCount} ${extraCount === 1 ? "line" : "lines"}` : l,
		),
		"bash",
		innerW,
		theme,
		{ text: "$ ", fg: theme.accentSecondary },
	);
	const hint = paintFg("ctrl+b for details · ctrl+g to background", theme.textDim);

	return [
		paintCardRow(alignRow(headLeft, headRight, innerW), width, theme.canvasBg, theme.panelBg, 2, rail),
		...cmdRendered.map((ln) => paintCardRow(ln, width, theme.canvasBg, theme.panelBg, 2, rail)),
		paintCardRow(clipAnsi(hint, innerW), width, theme.canvasBg, theme.panelBg, 2, rail),
	];
}

/** Compact single-row TUI3 lifecycle card for the latest tool in a visible batch. */
export function renderTui3ActivityBar(
	overlay: ToolOverlayView,
	width: number,
	theme: Tui3Theme,
): string[] {
	if (!overlay.visible || overlay.entries.length === 0 || width <= 6) return [];
	const entry = overlay.entries[overlay.entries.length - 1]!;
	const isErr = entry.status === "error";
	const isLive = entry.status === "live";
	const mark = isLive ? "●" : isErr ? "✗" : "✓";
	const tone = isErr ? theme.accentError : isLive ? theme.accentSecondary : theme.accentSuccess;
	const verb = isLive ? "running" : isErr ? "failed" : "done";
	const preview = sanitizeLine(entry.preview?.trim().split("\n")[0] ?? "");
	const innerW = cardInnerWidth(width);
	const left =
		`${paintFgBold(mark, tone)} ` +
		`${paintFgBold(entry.name, theme.accentPrimary)}` +
		(preview ? ` ${paintFg(preview, theme.textSecondary)}` : "");
	const right = paintFg(verb, isErr ? theme.accentError : theme.textMuted);
	return [
		paintCardRow(
			alignRow(left, right, innerW),
			width,
			theme.canvasBg,
			theme.panelBg,
			2,
			{ char: "▎", fg: tone, padLeft: 2 },
		),
	];
}

/**
 * Native TUI3 live tool/command overlay card (Ctrl+B / auto-shown while tools run).
 * Renders grouped concrete commands + streaming output tails on `theme.panelBg` / `theme.codeBg`
 * with a semantic left `▎` rail — zero hardcoded `rgb(68,68,76)` legacy bands.
 */
export function renderTui3ToolOverlay(
	overlay: ToolOverlayView,
	width: number,
	theme: Tui3Theme,
	maxHeight: number,
	nowMs = Date.now(),
): string[] {
	if (!overlay.visible || overlay.entries.length === 0 || width <= 6) return [];
	const innerW = cardInnerWidth(width);
	const groups: Array<ToolOverlayView["entries"]> = [];
	for (const entry of overlay.entries) {
		const prev = groups[groups.length - 1];
		const prevEntry = prev?.[0];
		if (prevEntry && prevEntry.name === entry.name && prevEntry.preview === entry.preview) {
			prev.push(entry);
		} else {
			groups.push([entry]);
		}
	}

	const anyLive = overlay.entries.some((e) => e.status === "live");
	const allError = overlay.entries.every((e) => e.status === "error");
	const railColor = anyLive ? theme.accentSecondary : allError ? theme.accentError : theme.accentSuccess;
	const rail = { char: "▎", fg: railColor, padLeft: 2 };
	const quietRail = { char: "▎", fg: theme.hairline, padLeft: 2 };

	const rows: string[] = [];
	for (const group of groups) {
		const rep = group[group.length - 1]!;
		const hasError = group.some((e) => e.status === "error");
		const hasLive = group.some((e) => e.status === "live");
		const mark = hasError ? "✗" : hasLive ? "●" : "✓";
		const markColor = hasError ? theme.accentError : hasLive ? theme.accentSecondary : theme.accentSuccess;
		const preview = sanitizeLine(rep.preview?.trim().split("\n")[0] ?? "");
		const elapsed = hasLive ? liveToolElapsed(rep, nowMs) : "";
		const silence = hasLive ? liveToolSilence(rep, nowMs) : "";
		const statusText = hasError
			? "failed"
			: hasLive
				? `running${elapsed ? ` · ${elapsed}` : ""}${silence ? ` · ${silence}` : ""}`
				: "done";
		const countText = group.length > 1 ? ` · ${group.length} calls` : "";
		const previewStyled = preview
			? rep.name === "Bash"
				? ` ${paintFg("$", theme.accentSecondary)} ${paintFg(preview, theme.textPrimary)}`
				: ` ${paintFg(preview, theme.accentSecondary)}`
			: "";
		const left = `${paintFgBold(mark, markColor)} ${paintFgBold(rep.name, theme.accentPrimary)}${previewStyled}`;
		const right = paintFg(`${statusText}${countText}`, hasError ? theme.accentError : theme.textMuted);
		rows.push(paintCardRow(alignRow(left, right, innerW), width, theme.canvasBg, theme.panelBg, 2, rail));

		for (const entry of group) {
			const outputLines = overlayOutputTail(entry.output);
			const pipePrefix: StyledSpan[] = [{ text: " │ ", fg: theme.hairline, bg: theme.codeBg }];
			for (const line of outputLines) {
				if (!line && outputLines.length === 1) continue;
				const fg = outputLineFg(line, theme);
				for (const outRow of wrapStyledSpans(
					[{ text: line, fg, bg: theme.codeBg }],
					theme.codeBg,
					innerW,
					{ prefixFirst: pipePrefix, prefixRest: pipePrefix },
				)) {
					rows.push(paintCardRow(outRow, width, theme.canvasBg, theme.panelBg, 2, quietRail));
				}
			}
		}
	}

	const cap = Math.max(1, Math.floor(maxHeight));
	return rows.slice(-cap);
}
