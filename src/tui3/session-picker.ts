import { stripVTControlCharacters } from "node:util";
import { sessionAge } from "../tui2/session-format.ts";
import {
	activeSessionPickerTab,
	availableSessionPickerTabs,
	extractSessionSummary,
	matchedSessionPanelItems,
	matchedSessionPickerItems,
	sessionPickerPageInfo,
} from "../tui2/session-panel-model.ts";
import type {
	SessionPanelView,
	SessionPickerRow,
	SessionPickerTab,
	SessionPickerTabHit,
	SessionPickerView,
} from "../tui2/view-state.ts";
import {
	bgSgr,
	clipAnsi,
	composeSurfaceSpans,
	fitWidth,
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	RESET,
	type StyledSpan,
	visibleWidth,
} from "./ansi-compose.ts";
import type { Tui3Theme } from "./theme.ts";

function sanitizeOneLine(raw: string | undefined): string {
	if (!raw) return "";
	return stripVTControlCharacters(raw)
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function clipPlainEllipsis(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols === 1) return "…";
	return `${clipAnsi(text, maxCols - 1)}…`;
}

function padEndCols(text: string, targetCols: number): string {
	const w = visibleWidth(text);
	return w >= targetCols ? text : `${text}${" ".repeat(targetCols - w)}`;
}

function wrapWords(raw: string, width: number, maxLines: number): string[] {
	const safeW = Math.max(8, width);
	const clean = sanitizeOneLine(raw);
	if (!clean) return [];
	const words = clean.split(" ");
	const lines: string[] = [];
	let current = "";
	for (const word of words) {
		if (!current) {
			current = visibleWidth(word) > safeW ? clipAnsi(word, safeW) : word;
			continue;
		}
		if (visibleWidth(current) + 1 + visibleWidth(word) <= safeW) {
			current += ` ${word}`;
		} else {
			lines.push(current);
			if (lines.length >= maxLines) break;
			current = visibleWidth(word) > safeW ? clipAnsi(word, safeW) : word;
		}
	}
	if (lines.length < maxLines && current) lines.push(current);
	if (lines.length === maxLines) {
		const joined = lines.join(" ");
		if (joined.length < clean.length) {
			const last = lines[maxLines - 1]!;
			lines[maxLines - 1] =
				visibleWidth(last) >= safeW ? `${clipAnsi(last, Math.max(1, safeW - 1))}…` : `${last}…`;
		}
	}
	return lines;
}

function alignCols(left: string, right: string, width: number): string {
	const safeW = Math.max(1, width);
	if (!right) return fitWidth(left, safeW);
	const rw = visibleWidth(right);
	if (rw >= safeW - 2) return fitWidth(left, safeW);
	const maxLeft = Math.max(1, safeW - rw - 2);
	const clippedLeft = clipAnsi(left, maxLeft);
	const lw = visibleWidth(clippedLeft);
	const gap = Math.max(1, safeW - lw - rw);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

function formatClockStamp(ms: number): string {
	const d = new Date(ms);
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	const hh = String(d.getHours()).padStart(2, "0");
	const mi = String(d.getMinutes()).padStart(2, "0");
	return `${mm}-${dd} ${hh}:${mi}`;
}

function formatRowTime(row: SessionPickerRow): { text: string; live: boolean; estimated: boolean } {
	if (row.activeHolder) {
		return { text: "● live", live: true, estimated: false };
	}
	const stamp = row.closed ?? row.date ?? "";
	const est = row.closeEstimated === true;
	const age = row.age?.trim() ?? "";
	if (stamp && age) {
		return { text: `${est ? "~" : ""}${stamp} · ${age}`, live: false, estimated: est };
	}
	if (stamp) {
		return { text: `${est ? "~" : ""}${stamp}`, live: false, estimated: est };
	}
	if (age) {
		return { text: `${age} ago`, live: false, estimated: est };
	}
	return { text: "", live: false, estimated: false };
}

function renderKeyHints(
	items: ReadonlyArray<readonly [key: string, desc: string, accent?: string]>,
	theme: Tui3Theme,
): string {
	const sep = ` ${paintFg("·", theme.textDim)} `;
	return items
		.map(([key, desc, accent]) => {
			const styledKey = accent ? paintFgBold(key, accent) : paintFg(key, theme.textPrimary);
			return `${styledKey} ${paintFg(desc, theme.textMuted)}`;
		})
		.join(sep);
}

function renderTabPill(
	tab: SessionPickerTab,
	active: boolean,
	count: number,
	theme: Tui3Theme,
): string {
	const name = tab === "local" ? "This dir" : tab === "all" ? "Other" : "External";
	const label = `${name} ${count}`;
	if (active) {
		return `${bgSgr(theme.elevatedBg)}${paintFgBold(` ● ${label} `, theme.accentPrimary)}${RESET}${bgSgr(theme.panelBg)}`;
	}
	return paintFg(` ${label} `, theme.textMuted);
}

function previewSectionHeader(title: string, theme: Tui3Theme): string {
	return `${paintFg("▎", theme.accentPrimary)} ${paintFgBold(title, theme.textPrimary)}`;
}

function renderSearchStrip(
	query: string,
	placeholder: string,
	rightHint: string,
	innerW: number,
	theme: Tui3Theme,
	focused = false,
): string {
	const active = focused || Boolean(query);
	const rightW = rightHint ? visibleWidth(rightHint) + 2 : 0;
	const inputW = Math.max(8, innerW - rightW - 4);
	const spans: StyledSpan[] = [
		{ text: "▎", fg: active ? theme.accentPrimary : theme.hairline, bg: theme.codeBg },
		{ text: " ⌕ ", fg: active ? theme.accentPrimary : theme.textMuted, bg: theme.codeBg, bold: active },
	];
	if (query) {
		const clipped =
			visibleWidth(query) > inputW - 2 ? `…${query.slice(-(Math.max(1, inputW - 3)))}` : query;
		spans.push({ text: clipped, fg: theme.textPrimary, bg: theme.codeBg, bold: true });
		spans.push({ text: "▍", fg: theme.accentPrimary, bg: theme.codeBg });
	} else {
		if (focused) {
			spans.push({ text: "▍", fg: theme.accentPrimary, bg: theme.codeBg });
		}
		spans.push({ text: placeholder, fg: theme.textDim, bg: theme.codeBg });
	}
	const leftPart = composeSurfaceSpans(spans, theme.codeBg, Math.max(1, innerW - rightW));
	if (!rightHint) return leftPart;
	const rightPart = composeSurfaceSpans(
		[{ text: ` ${rightHint} `, fg: theme.textMuted, bg: theme.codeBg }],
		theme.codeBg,
		rightW,
	);
	return `${leftPart}${rightPart}`;
}

function renderListRowLine(
	row: SessionPickerRow,
	selected: boolean,
	tab: SessionPickerTab,
	hasQuery: boolean,
	matchSnippet: string | undefined,
	p: SessionPickerView,
	listW: number,
	theme: Tui3Theme,
): string {
	const isConfirmDelete = selected && p.confirmDelete?.id === row.id;
	const isConfirmImport = selected && p.confirmImport?.id === row.id;
	const isRenaming = selected && p.renaming?.id === row.id;

	const rowBg = isConfirmDelete
		? theme.accentError
		: isConfirmImport
			? theme.accentSecondary
			: selected
				? theme.accentPrimary
				: theme.panelBg;
	const invertedFg = theme.canvasBg;

	const seqText =
		row.source && row.source !== "local"
			? `@${row.source}`
			: row.seq != null
				? `#${row.seq}`
				: "";
	const seqPadded = seqText
		? `${padEndCols(seqText, row.source && row.source !== "local" ? 7 : 4)} `
		: "";
	const wsBadge = tab === "all" && row.workspaceLabel ? `${row.workspaceLabel} · ` : "";
	const baseLabel = sanitizeOneLine(row.title || row.label) || "(untitled session)";
	const timeInfo = formatRowTime(row);
	const rightText = isConfirmDelete
		? "Delete? y/n"
		: isConfirmImport
			? "Import? y/n"
			: timeInfo.text;
	const rightFg = selected
		? invertedFg
		: timeInfo.live
			? theme.accentSuccess
			: timeInfo.estimated
				? theme.textDim
				: theme.textMuted;

	const rightW = rightText ? visibleWidth(rightText) + 2 : 0;
	const prefixLen = 3 + visibleWidth(seqPadded);
	const bodyBudget = Math.max(8, listW - prefixLen - rightW - 1);

	const spans: StyledSpan[] = [
		{
			text: selected ? " ▸ " : "   ",
			fg: selected ? invertedFg : theme.textDim,
			bg: rowBg,
			bold: selected,
		},
	];
	if (seqPadded) {
		spans.push({
			text: seqPadded,
			fg: selected
				? invertedFg
				: row.source && row.source !== "local"
					? theme.accentThinking
					: theme.textDim,
			bg: rowBg,
		});
	}

	if (isRenaming) {
		const draft = p.renaming!.draft;
		const maxDraft = Math.max(4, bodyBudget - 3);
		const shown =
			visibleWidth(draft) > maxDraft ? draft.slice(-(maxDraft)) : draft;
		spans.push({ text: ` ${shown}`, fg: theme.textPrimary, bg: theme.codeBg, bold: true });
		spans.push({ text: "▍ ", fg: theme.accentPrimary, bg: theme.codeBg, bold: true });
	} else {
		const cp = row.checkpoint ? ` [${row.checkpoint}]` : "";
		const snip =
			hasQuery && matchSnippet ? ` · ${sanitizeOneLine(matchSnippet)}` : "";
		const fullBody = `${wsBadge}${baseLabel}${cp}${snip}`;
		const clippedBody = clipPlainEllipsis(fullBody, bodyBudget);

		let rest = clippedBody;
		if (wsBadge && rest.startsWith(wsBadge)) {
			spans.push({
				text: wsBadge,
				fg: selected ? invertedFg : theme.accentSecondary,
				bg: rowBg,
			});
			rest = rest.slice(wsBadge.length);
		}
		if (rest.length > 0) {
			const titleLen = Math.min(rest.length, baseLabel.length);
			const titlePart = rest.slice(0, titleLen);
			const tailPart = rest.slice(titleLen);
			if (titlePart) {
				spans.push({
					text: titlePart,
					fg: selected ? invertedFg : theme.textPrimary,
					bg: rowBg,
					bold: selected,
				});
			}
			if (tailPart) {
				spans.push({
					text: tailPart,
					fg: selected ? invertedFg : theme.textMuted,
					bg: rowBg,
				});
			}
		}
	}

	if (!rightText) {
		return composeSurfaceSpans(spans, rowBg, listW);
	}
	const leftPart = composeSurfaceSpans(spans, rowBg, Math.max(1, listW - rightW));
	const rightPart = composeSurfaceSpans(
		[
			{
				text: ` ${rightText} `,
				fg: rightFg,
				bg: rowBg,
				bold: timeInfo.live || isConfirmDelete || isConfirmImport,
			},
		],
		rowBg,
		rightW,
	);
	return `${leftPart}${rightPart}`;
}

function renderPickerPreviewLines(
	sel: SessionPickerRow | undefined,
	match: { inTranscript: boolean; snippet?: string; source?: string; messageNumber?: number; messageTotal?: number } | undefined,
	hasQuery: boolean,
	tab: SessionPickerTab,
	projectWorkState: string[] | undefined,
	detailW: number,
	maxRows: number,
	theme: Tui3Theme,
): string[] {
	const out: string[] = [];
	const push = (line: string): void => {
		if (out.length < maxRows) out.push(fitWidth(line, detailW));
	};

	if (!sel) {
		push(paintFg("Select a session to preview", theme.textMuted));
		return out;
	}

	// 1. Headline: immediate content title
	const headline = sanitizeOneLine(sel.title || sel.label) || "(untitled session)";
	for (const line of wrapWords(headline, detailW, 2)) {
		push(paintFgBold(line, theme.textPrimary));
	}

	// 2. Time & status strip: exact close time + relative age + message count
	if (sel.activeHolder) {
		const tty = sel.activeHolder.tty ? ` · ${sel.activeHolder.tty}` : "";
		const liveBadge = `${paintFgBold("● Running in another terminal", theme.accentSuccess)} ${paintFg(`PID ${sel.activeHolder.pid}${tty}`, theme.textMuted)}`;
		push(liveBadge);
		const subParts: string[] = [];
		if (sel.opened) subParts.push(`opened ${sel.opened}`);
		if (sel.messages != null) subParts.push(`${sel.messages}${sel.messagesTruncated ? "+" : ""} msgs`);
		if (sel.seq != null) subParts.push(`#${sel.seq}`);
		subParts.push("selecting offers fork");
		push(paintFg(subParts.join(" · "), theme.textMuted));
	} else {
		const timeParts: string[] = [];
		if (sel.closed) {
			const label = sel.closeEstimated ? "Last seen" : "Closed";
			const tone = sel.closeEstimated ? theme.textSecondary : theme.accentPrimary;
			timeParts.push(
				`${paintFgBold(`${label} ${sel.closed}`, tone)}${sel.age ? paintFg(` (${sel.age} ago)`, theme.textMuted) : ""}`,
			);
		} else if (sel.date) {
			timeParts.push(
				`${paintFg(`Last seen ${sel.date}`, theme.textSecondary)}${sel.age ? paintFg(` (${sel.age} ago)`, theme.textMuted) : ""}`,
			);
		}
		if (sel.messages != null) {
			timeParts.push(paintFg(`${sel.messages}${sel.messagesTruncated ? "+" : ""} msgs`, theme.textMuted));
		}
		if (sel.seq != null) {
			timeParts.push(paintFg(`#${sel.seq}`, theme.textDim));
		}
		if (timeParts.length > 0) push(timeParts.join(paintFg(" · ", theme.textDim)));

		const metaParts: string[] = [];
		if (sel.opened) metaParts.push(`opened ${sel.opened}`);
		if (sel.workspaceLabel) {
			metaParts.push(sel.source && sel.source !== "local" ? `@${sel.source} · ${sel.workspaceLabel}` : sel.workspaceLabel);
		}
		if (sel.checkpoint) metaParts.push(`state: ${sel.checkpoint}`);
		metaParts.push(`id ${sel.id.slice(0, 8)}`);
		push(paintFg(metaParts.join(" · "), theme.textDim));
	}

	// 3. Search match callout (when searching inside transcripts)
	if (hasQuery && match?.inTranscript && match.snippet && out.length + 2 < maxRows) {
		const who = match.source === "you" ? "you" : "assistant";
		const pos =
			match.messageNumber && match.messageTotal
				? ` #${match.messageNumber}/${match.messageTotal}`
				: "";
		push("");
		push(paintFgBold(`Match · ${who}${pos}`, theme.accentPrimary));
		for (const line of wrapWords(match.snippet, Math.max(8, detailW - 3), 2)) {
			push(
				composeSurfaceSpans(
					[
						{ text: "▎ ", fg: theme.accentPrimary, bg: theme.codeBg },
						{ text: line, fg: theme.textPrimary, bg: theme.codeBg },
					],
					theme.codeBg,
					detailW,
				),
			);
		}
	}

	// 4. Recap or Work state first — instant understanding of what was done / left off
	const workState = sel.workState?.length ? sel.workState : tab === "local" ? projectWorkState : undefined;
	if (sel.recap && out.length + 2 < maxRows) {
		push("");
		push(previewSectionHeader("Summary", theme));
		const summaryBudget = Math.max(4, Math.min(12, maxRows - out.length - 4));
		const recapLines: string[] = [];
		for (const part of sel.recap.split("\n")) {
			if (!part.trim()) {
				if (recapLines.length > 0 && recapLines[recapLines.length - 1] !== "") {
					recapLines.push("");
				}
				continue;
			}
			recapLines.push(...wrapWords(part, Math.max(8, detailW - 2), summaryBudget));
			if (recapLines.length >= summaryBudget) break;
		}
		for (const line of recapLines.slice(0, summaryBudget)) {
			push(line ? `  ${paintFg(line, theme.textPrimary)}` : "");
		}
	} else if (workState && workState.length > 0 && out.length + 2 < maxRows) {
		push("");
		push(previewSectionHeader(sel.workState?.length ? "Where you left off" : "Workspace state", theme));
		for (const raw of workState.slice(0, 2)) {
			for (const line of wrapWords(raw, Math.max(8, detailW - 2), 1)) {
				push(`  ${paintFg(line, theme.textSecondary)}`);
			}
		}
	}

	// 5. Started with (user's opening ask)
	if (sel.label && out.length + 2 <= maxRows) {
		push("");
		push(paintFg("Started with", theme.textMuted));
		const startBudget = sel.lastContent ? 2 : 3;
		for (const [idx, line] of wrapWords(sel.label, Math.max(8, detailW - 2), startBudget).entries()) {
			const lead = idx === 0 ? paintFgBold("›", theme.accentPrimary) : " ";
			push(`${lead} ${paintFg(line, theme.textPrimary)}`);
		}
	}

	// 6. Ended with (last reply / message)
	if (sel.detailLoading && out.length + 2 <= maxRows) {
		push("");
		push(paintFg("Loading latest message…", theme.textDim));
	} else if (sel.lastContent && out.length + 2 <= maxRows) {
		push("");
		push(paintFg("Ended with", theme.textMuted));
		const budget = Math.max(1, Math.min(3, maxRows - out.length));
		for (const [idx, line] of wrapWords(sel.lastContent, Math.max(8, detailW - 2), budget).entries()) {
			const lead = idx === 0 ? paintFgBold("↳", theme.accentSecondary) : " ";
			push(`${lead} ${paintFg(line, theme.textSecondary)}`);
		}
	}

	return out;
}

export interface SessionPickerLayout {
	lines: string[];
	/** 0-based line offset inside `lines` of the header/tab strip. */
	tabRowOffset: number;
	tabs: SessionPickerTabHit[];
	/** 0-based line offsets inside `lines` for each visible selectable session row. */
	listRows: Array<{ offset: number; index: number; leftCol: number; rightCol: number }>;
}

/**
 * Native TUI3 session picker overlay (`/resume`) with clickable tab/row hit geometry.
 * Matches `/usage` surface & tab-pill chrome while using the `/` menu's solid
 * `accentPrimary` + `canvasBg` selection highlight bar on the active row.
 */
export function renderTui3SessionPickerWithLayout(
	p: SessionPickerView,
	width: number,
	theme: Tui3Theme,
	maxHeight = 24,
): SessionPickerLayout {
	if (width <= 6) return { lines: [], tabRowOffset: -1, tabs: [], listRows: [] };
	const marginX = 2;
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((width - 4) / 2)));
	const cardW = Math.max(1, width - padOuter * 2);
	const innerW = Math.max(1, cardW - 4);
	// 1-based inner content start column: padOuter + rail (1) + padLeft (2) + 1
	const contentStartCol = padOuter + 4;
	const rail = { char: "▎", fg: theme.accentPrimary, padLeft: 2 };
	const card = (content: string): string =>
		paintCardRow(content, width, theme.canvasBg, theme.panelBg, marginX, rail);

	const query = p.query ?? "";
	const hasQuery = query.trim().length > 0;
	const tab = activeSessionPickerTab(p);
	const tabs = availableSessionPickerTabs(p);
	const matches = matchedSessionPickerItems(p);
	const activeTotal =
		tab === "all"
			? (p.allSessions?.length ?? 0)
			: tab === "external"
				? (p.externalSessions?.length ?? 0)
				: p.sessions.length;
	const pageInfo = sessionPickerPageInfo(p, matches.length);
	const selectedMatch = matches[pageInfo.safeSelected];
	const selectedRow = selectedMatch?.item;

	const out: string[] = [card("")];
	const tabRowOffset = out.length;

	// Header: accent dot + title + elevated pill tabs (matching /usage) + counter
	const tabCounts: Record<SessionPickerTab, number> = {
		local: p.sessions.length,
		all: p.allSessions?.length ?? 0,
		external: p.externalSessions?.length ?? 0,
	};
	const titlePrefix = `${paintFgBold("●", theme.accentPrimary)} ${paintFgBold("Sessions", theme.textPrimary)}`;
	const tabHits: SessionPickerTabHit[] = [];
	let tabsStr = "";
	if (tabs.length > 1) {
		let col = contentStartCol + visibleWidth(titlePrefix) + 2;
		const renderedPills: string[] = [];
		tabs.forEach((t, idx) => {
			if (idx > 0) col += 1;
			const pill = renderTabPill(t, t === tab, tabCounts[t], theme);
			const pw = visibleWidth(pill);
			tabHits.push({
				tab: t,
				startCol: col,
				endCol: col + Math.max(1, pw) - 1,
			});
			col += pw;
			renderedPills.push(pill);
		});
		tabsStr = `  ${renderedPills.join(" ")}`;
	}
	const headerLeft = `${titlePrefix}${tabsStr}`;
	const countPart =
		matches.length > 0
			? `${pageInfo.safeSelected + 1}/${matches.length}${pageInfo.totalPages > 1 ? ` · p${pageInfo.page + 1}/${pageInfo.totalPages}` : ""}`
			: `0/${activeTotal}`;
	const headerRight = p.statusNote
		? `${paintFgBold(p.statusNote, theme.accentSuccess)}  ${paintFg(countPart, theme.textMuted)}`
		: paintFg(countPart, theme.textMuted);
	out.push(card(alignCols(headerLeft, headerRight, innerW)));

	// Search bar
	const indexHint =
		p.indexing && p.indexing.done < p.indexing.total
			? `indexing ${p.indexing.done}/${p.indexing.total}…`
			: "";
	out.push(
		card(
			renderSearchStrip(
				query,
				"Search title, message, #seq, title:…, you:…, ai:…",
				indexHint,
				innerW,
				theme,
				hasQuery,
			),
		),
	);
	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));

	if (activeTotal === 0 && tabs.length <= 1) {
		out.push(card(paintFg("No previous sessions for this directory.", theme.textMuted)));
		out.push(card(""));
		out.push(card(renderKeyHints([["Esc", "close"]], theme)));
		out.push(card(""));
		const cap = Math.max(4, maxHeight);
		return {
			lines: out.slice(0, cap),
			tabRowOffset: tabRowOffset < cap ? tabRowOffset : -1,
			tabs: tabHits,
			listRows: [],
		};
	}

	// Body budget: reserve top chrome (4 rows) + bottom chrome (3 rows)
	const bodyBudget = Math.max(6, Math.min(20, maxHeight - 7));
	const splitView = innerW >= 68;
	const listW = splitView ? Math.max(30, Math.floor(innerW * 0.54)) : innerW;
	const detailW = splitView ? Math.max(24, innerW - listW - 3) : 0;

	const listLines: string[] = [];
	const rowIndices: number[] = [];
	if (matches.length === 0) {
		listLines.push(
			paintFg(
				hasQuery
					? `No matching conversations for "${query}".`
					: tab === "external"
						? "No external conversations found."
						: tab === "all"
							? "No sessions found in other workspaces."
							: "No previous sessions for this directory.",
				theme.textMuted,
			),
		);
		if (hasQuery) {
			listLines.push(
				paintFg("Try keywords, #seq, title:…, you:…, or ai:…", theme.textDim),
			);
		}
	} else {
		const rowSliceEnd = Math.min(pageInfo.end, pageInfo.start + bodyBudget);
		for (let i = pageInfo.start; i < rowSliceEnd; i++) {
			const { item, match } = matches[i]!;
			rowIndices.push(i);
			listLines.push(
				renderListRowLine(
					item,
					i === pageInfo.safeSelected,
					tab,
					hasQuery,
					match.inTranscript ? match.snippet : undefined,
					p,
					listW,
					theme,
				),
			);
		}
	}

	const listRows: Array<{ offset: number; index: number; leftCol: number; rightCol: number }> = [];
	const listStartOffset = out.length;
	const listLeftCol = contentStartCol;
	const listRightCol = contentStartCol + listW - 1;

	if (splitView) {
		const previewLines = renderPickerPreviewLines(
			selectedRow,
			selectedMatch?.match,
			hasQuery,
			tab,
			p.workState,
			detailW,
			bodyBudget,
			theme,
		);
		const paneHeight = Math.min(bodyBudget, Math.max(listLines.length, previewLines.length, 6));
		const divider = ` ${paintFg("│", theme.hairline)} `;
		for (let r = 0; r < paneHeight; r++) {
			if (r < rowIndices.length) {
				listRows.push({
					offset: listStartOffset + r,
					index: rowIndices[r]!,
					leftCol: listLeftCol,
					rightCol: listRightCol,
				});
			}
			const leftCell = fitWidth(listLines[r] ?? "", listW);
			const rightCell = fitWidth(previewLines[r] ?? "", detailW);
			out.push(card(`${leftCell}${divider}${rightCell}`));
		}
	} else {
		const shownCount = Math.min(listLines.length, bodyBudget);
		for (let r = 0; r < shownCount; r++) {
			if (r < rowIndices.length) {
				listRows.push({
					offset: listStartOffset + r,
					index: rowIndices[r]!,
					leftCol: listLeftCol,
					rightCol: listRightCol,
				});
			}
			out.push(card(fitWidth(listLines[r] ?? "", innerW)));
		}
		if (selectedRow && out.length + 3 < maxHeight) {
			out.push(card(paintFg("─".repeat(innerW), theme.hairline)));
			const compactTime = formatRowTime(selectedRow);
			const meta = selectedRow.activeHolder
				? paintFgBold(`● Running in another terminal (PID ${selectedRow.activeHolder.pid})`, theme.accentSuccess)
				: `${paintFgBold(selectedRow.closeEstimated ? "Last seen" : "Closed", selectedRow.closeEstimated ? theme.textSecondary : theme.accentPrimary)} ${paintFg(`${compactTime.text}${selectedRow.messages != null ? ` · ${selectedRow.messages} msgs` : ""}`, theme.textMuted)}`;
			out.push(card(fitWidth(meta, innerW)));
		}
	}

	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));

	const footerItems: Array<readonly [string, string, string?]> = p.renaming
		? [
				["↵", "save rename", theme.accentPrimary],
				["Ctrl+U", "clear"],
				["Esc", "cancel"],
			]
		: p.confirmDelete
			? [
					["y / ↵", "confirm delete", theme.accentError],
					["n / Esc", "cancel"],
				]
			: p.confirmImport
				? [
						["y / ↵", "import", theme.accentSecondary],
						["n / Esc", "cancel"],
					]
				: [
						["↑↓", "navigate"],
						["←→", "page"],
						["↵", tab === "external" ? "import" : "resume", theme.accentPrimary],
						["F2", "rename"],
						["F4", "delete"],
						...(tabs.length > 1 ? ([["Tab", "switch"]] as const) : []),
						["Esc", hasQuery ? "clear" : "close"],
					];
	out.push(card(clipAnsi(renderKeyHints(footerItems, theme), innerW)));
	out.push(card(""));

	const cap = Math.max(4, maxHeight);
	return {
		lines: out.slice(0, cap),
		tabRowOffset: tabRowOffset < cap ? tabRowOffset : -1,
		tabs: tabHits,
		listRows: listRows.filter((r) => r.offset < cap),
	};
}

/**
 * Native TUI3 session picker overlay (`/resume`).
 */
export function renderTui3SessionPicker(
	p: SessionPickerView,
	width: number,
	theme: Tui3Theme,
	maxHeight = 24,
): string[] {
	return renderTui3SessionPickerWithLayout(p, width, theme, maxHeight).lines;
}

/**
 * Native TUI3 full-screen session browser (`/sessions`).
 * Shares the same solid `accentPrimary` selection highlight, right-aligned close
 * times, and content-first preview as the `/resume` picker and `/` menu.
 */
export function renderTui3SessionPanel(
	p: SessionPanelView,
	width: number,
	height: number,
	theme: Tui3Theme,
): string[] {
	const safeW = Math.max(20, Math.floor(width));
	const safeH = Math.max(8, Math.floor(height));
	const marginX = 2;
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((safeW - 4) / 2)));
	const cardW = Math.max(1, safeW - padOuter * 2);
	const innerW = Math.max(1, cardW - 4);
	const rail = { char: "▎", fg: theme.accentPrimary, padLeft: 2 };
	const card = (content: string): string =>
		paintCardRow(content, safeW, theme.canvasBg, theme.panelBg, marginX, rail);

	const matches = matchedSessionPanelItems(p);
	const hasFilter = p.filter.trim().length > 0;
	const safeIndex = Math.min(Math.max(0, p.index), Math.max(0, matches.length - 1));
	const selectedMatch = matches[safeIndex];

	const out: string[] = [
		paintSurfaceBand("", safeW, theme.canvasBg),
		card(""),
	];

	const indexingTag =
		p.indexing && p.indexing.done < p.indexing.total
			? ` · indexing ${p.indexing.done}/${p.indexing.total}`
			: "";
	const counter = hasFilter
		? `${matches.length}/${p.sessions.length} · ${matches.length === 0 ? 0 : safeIndex + 1}/${matches.length}${indexingTag}`
		: `${matches.length} sessions · ${matches.length === 0 ? 0 : safeIndex + 1}/${matches.length}${indexingTag}`;
	out.push(
		card(
			alignCols(
				`${paintFgBold("●", theme.accentPrimary)} ${paintFgBold("Sessions", theme.textPrimary)}`,
				paintFg(counter, theme.textMuted),
				innerW,
			),
		),
	);

	// Filter bar
	const filterPlaceholder = p.filtering
		? "Type word, phrase, or shortcut…"
		: "Press / to filter sessions…";
	out.push(
		card(
			renderSearchStrip(
				p.filter,
				filterPlaceholder,
				p.confirmDelete ? `Delete ${p.confirmDelete.slice(0, 8)}? (y/N)` : "",
				innerW,
				theme,
				p.filtering || hasFilter,
			),
		),
	);
	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));

	// Reserve chrome: 2 top + 3 header/search/rule + 3 bottom rule/footer/pad + 1 bottom canvas = 9
	const bodyH = Math.max(4, safeH - 9);
	const splitView = innerW >= 68;
	const listW = splitView ? Math.max(30, Math.floor(innerW * 0.54)) : innerW;
	const detailW = splitView ? Math.max(24, innerW - listW - 3) : 0;

	const scrollOffset = Math.max(0, safeIndex - Math.floor(bodyH / 2));
	const visible = matches.slice(scrollOffset, scrollOffset + bodyH);

	const listLines: string[] = visible.map(({ item: s, match }, i) => {
		const actualIndex = scrollOffset + i;
		const selected = actualIndex === safeIndex;
		const isConfirmDelete = selected && p.confirmDelete === s.id;
		const rowBg = isConfirmDelete
			? theme.accentError
			: selected
				? theme.accentPrimary
				: theme.panelBg;
		const invertedFg = theme.canvasBg;
		const displayMs = s.closedAt ?? s.mtimeMs;
		const est = s.closedAt == null;
		const timeText = isConfirmDelete
			? "Delete? y/n"
			: `${est ? "~" : ""}${formatClockStamp(displayMs)} · ${sessionAge(displayMs)}`;
		const seqText = s.seq != null ? `${padEndCols(`#${s.seq}`, 4)} ` : "";
		const label = sanitizeOneLine(s.title || extractSessionSummary(s.firstUserLine)) || "(untitled session)";
		const matchHint =
			hasFilter && match.inTranscript && match.snippet
				? ` · ${sanitizeOneLine(match.snippet)}`
				: "";
		const rightW = visibleWidth(timeText) + 2;
		const bodyBudget = Math.max(8, listW - 3 - visibleWidth(seqText) - rightW - 1);
		const clippedBody = clipPlainEllipsis(`${label}${matchHint}`, bodyBudget);
		const titleLen = Math.min(clippedBody.length, label.length);
		const titlePart = clippedBody.slice(0, titleLen);
		const tailPart = clippedBody.slice(titleLen);

		const spans: StyledSpan[] = [
			{ text: selected ? " ▸ " : "   ", fg: selected ? invertedFg : theme.textDim, bg: rowBg, bold: selected },
		];
		if (seqText) {
			spans.push({ text: seqText, fg: selected ? invertedFg : theme.textDim, bg: rowBg });
		}
		if (titlePart) {
			spans.push({
				text: titlePart,
				fg: selected ? invertedFg : theme.textPrimary,
				bg: rowBg,
				bold: selected,
			});
		}
		if (tailPart) {
			spans.push({
				text: tailPart,
				fg: selected ? invertedFg : theme.textMuted,
				bg: rowBg,
			});
		}
		const leftPart = composeSurfaceSpans(spans, rowBg, Math.max(1, listW - rightW));
		const rightPart = composeSurfaceSpans(
			[
				{
					text: ` ${timeText} `,
					fg: selected ? invertedFg : est ? theme.textDim : theme.textMuted,
					bg: rowBg,
					bold: isConfirmDelete,
				},
			],
			rowBg,
			rightW,
		);
		return `${leftPart}${rightPart}`;
	});

	const detailLines: string[] = [];
	if (splitView) {
		const pushD = (line: string): void => {
			if (detailLines.length < bodyH) detailLines.push(fitWidth(line, detailW));
		};
		if (p.detailLoading) {
			pushD(paintFg("Loading preview…", theme.textMuted));
		} else if (p.detail && matches.length > 0) {
			const d = p.detail;
			const headline = sanitizeOneLine(d.title || d.firstContent || selectedMatch?.item.firstUserLine) || "(untitled session)";
			for (const line of wrapWords(headline, detailW, 2)) {
				pushD(paintFgBold(line, theme.textPrimary));
			}
			const closeLabel = d.closeEstimated ? "Last seen" : "Closed";
			const closeStamp = formatClockStamp(d.closedAt ?? d.lastSeenAt);
			const closeTone = d.closeEstimated ? theme.textSecondary : theme.accentPrimary;
			const closeAge = sessionAge(d.closedAt ?? d.lastSeenAt);
			pushD(
				`${paintFgBold(`${closeLabel} ${closeStamp}`, closeTone)} ${paintFg(`(${closeAge} ago) · ${d.truncated ? `${d.count}+` : d.count} msgs`, theme.textMuted)}`,
			);
			const subMeta: string[] = [];
			if (d.openedAt != null) subMeta.push(`opened ${formatClockStamp(d.openedAt)}`);
			subMeta.push(`${d.userCount} you · ${d.assistantCount} ai · ${d.toolCount} tools`);
			pushD(paintFg(subMeta.join(" · "), theme.textDim));

			if (hasFilter && selectedMatch?.match.inTranscript && selectedMatch.match.snippet && detailLines.length + 2 < bodyH) {
				const who = selectedMatch.match.source === "you" ? "you" : "assistant";
				pushD("");
				pushD(paintFgBold(`Match · ${who}`, theme.accentPrimary));
				for (const line of wrapWords(selectedMatch.match.snippet, Math.max(8, detailW - 3), 2)) {
					pushD(
						composeSurfaceSpans(
							[
								{ text: "▎ ", fg: theme.accentPrimary, bg: theme.codeBg },
								{ text: line, fg: theme.textPrimary, bg: theme.codeBg },
							],
							theme.codeBg,
							detailW,
						),
					);
				}
			}
			if (d.recap && detailLines.length + 2 < bodyH) {
				pushD("");
				pushD(previewSectionHeader("Summary", theme));
				const summaryBudget = Math.max(4, Math.min(12, bodyH - detailLines.length - 4));
				const recapLines: string[] = [];
				for (const part of d.recap.split("\n")) {
					if (!part.trim()) {
						if (recapLines.length > 0 && recapLines[recapLines.length - 1] !== "") {
							recapLines.push("");
						}
						continue;
					}
					recapLines.push(...wrapWords(part, Math.max(8, detailW - 2), summaryBudget));
					if (recapLines.length >= summaryBudget) break;
				}
				for (const line of recapLines.slice(0, summaryBudget)) {
					pushD(line ? `  ${paintFg(line, theme.textPrimary)}` : "");
				}
			}
			if (d.firstContent && detailLines.length + 2 < bodyH) {
				pushD("");
				pushD(paintFg(d.truncated ? "First loaded message" : "Started with", theme.textMuted));
				for (const [idx, line] of wrapWords(d.firstContent, Math.max(8, detailW - 2), 3).entries()) {
					const lead = idx === 0 ? paintFgBold("›", theme.accentPrimary) : " ";
					pushD(`${lead} ${paintFg(line, theme.textPrimary)}`);
				}
			}
			if (d.lastContent && detailLines.length + 2 < bodyH) {
				pushD("");
				pushD(paintFg("Ended with", theme.textMuted));
				const budget = Math.max(2, Math.min(4, bodyH - detailLines.length - 1));
				for (const [idx, line] of wrapWords(d.lastContent, Math.max(8, detailW - 2), budget).entries()) {
					const lead = idx === 0 ? paintFgBold("↳", theme.accentSecondary) : " ";
					pushD(`${lead} ${paintFg(line, theme.textSecondary)}`);
				}
			}
			if (detailLines.length + 1 < bodyH) {
				pushD("");
				pushD(paintFg(`id ${d.id.slice(0, 8)}`, theme.textDim));
			}
		} else {
			pushD(paintFg("No session selected", theme.textMuted));
		}
	}

	const divider = ` ${paintFg("│", theme.hairline)} `;
	for (let r = 0; r < bodyH; r++) {
		if (splitView) {
			const leftCell = fitWidth(listLines[r] ?? "", listW);
			const rightCell = fitWidth(detailLines[r] ?? "", detailW);
			out.push(card(`${leftCell}${divider}${rightCell}`));
		} else {
			out.push(card(fitWidth(listLines[r] ?? "", innerW)));
		}
	}

	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));
	const footer = p.confirmDelete
		? renderKeyHints(
				[
					[`Delete ${p.confirmDelete.slice(0, 8)}?`, "", theme.accentError],
					["y", "confirm", theme.accentError],
					["n", "cancel"],
				],
				theme,
			)
		: renderKeyHints(
				[
					["↑↓ / j k", "navigate"],
					["↵", "resume", theme.accentPrimary],
					["d", "delete"],
					["/", "filter"],
					["Esc / q", "close"],
				],
				theme,
			);
	out.push(card(clipAnsi(footer, innerW)));
	out.push(card(""));

	while (out.length < safeH) {
		out.push(paintSurfaceBand("", safeW, theme.canvasBg));
	}
	return out.slice(0, safeH);
}
