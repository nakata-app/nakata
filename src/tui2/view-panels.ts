// Modal/panel presentation facade plus session browser, conflict resolution,
// and swarm inspector panels. Overlays & pickers live in ./view-panel-overlays.ts
// and ./view-panel-pickers.ts.

import {
	activeSessionPickerTab,
	availableSessionPickerTabs,
	extractSessionSummary,
	filteredSessionPanelItems,
	filteredSessionPickerItems,
	matchedSessionPanelItems,
	matchedSessionPickerItems,
	selectedSessionPanelItem,
	selectedSessionPickerItem,
	sessionAge,
	sessionPickerPageInfo,
} from "./session-panel-model.ts";
import { paint, paintBold } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { renderSwarmList, renderSwarmView, renderSwarmWorker } from "./swarm-view.ts";
import { paintSelected, renderBorderBox } from "./view-chrome.ts";
import {
	diffViewerMaxScroll,
	formatPermissionDetail,
	renderAnswerOverlay,
	renderBand,
	renderBtwOverlay,
	renderDiffViewer,
	renderHelpPanel,
	renderPermission,
	renderQuestion,
	renderWireInbox,
	wrapPlainWords,
} from "./view-panel-overlays.ts";
import {
	buildWirePickerLayout,
	PICKER_ACCENT,
	renderEffortPicker,
	renderImageWizard,
	renderModelPicker,
	renderReverseSearch,
	renderSkillPicker,
	renderThemePicker,
	renderWhatsAppSetup,
	renderWirePicker,
	shouldAnimateEffortPicker,
	type WirePickerLayout,
} from "./view-panel-pickers.ts";
import type {
	SessionConflictView,
	SessionPanelView,
	SessionPickerView,
	SwarmInspectorState,
} from "./view-state.ts";

export {
	buildWirePickerLayout,
	diffViewerMaxScroll,
	extractSessionSummary,
	filteredSessionPanelItems,
	filteredSessionPickerItems,
	formatPermissionDetail,
	matchedSessionPanelItems,
	matchedSessionPickerItems,
	PICKER_ACCENT,
	renderAnswerOverlay,
	renderBtwOverlay,
	renderDiffViewer,
	renderEffortPicker,
	renderHelpPanel,
	renderImageWizard,
	renderModelPicker,
	renderPermission,
	renderQuestion,
	renderReverseSearch,
	renderSkillPicker,
	renderThemePicker,
	renderWhatsAppSetup,
	renderWireInbox,
	renderWirePicker,
	selectedSessionPanelItem,
	selectedSessionPickerItem,
	shouldAnimateEffortPicker,
	type WirePickerLayout,
};

/** Render the agy-style session picker: tabs, live search, paginated list, and detail pane. */
export function renderSessionPicker(
	p: SessionPickerView,
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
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

	const tabLabel = (t: "local" | "all" | "external"): string => {
		const count =
			t === "all"
				? (p.allSessions?.length ?? 0)
				: t === "external"
					? (p.externalSessions?.length ?? 0)
					: p.sessions.length;
		const name = t === "local" ? "This dir" : t === "all" ? "Other" : "External";
		const txt = `${name} (${count})`;
		return t === tab ? paintBold(`[${txt}]`, theme.header) : paint(txt, theme.system);
	};
	const tabsSuffix = tabs.length > 1 ? `  ${tabs.map(tabLabel).join("  ")}` : "";
	const statusSuffix = p.statusNote ? `  ${paint(p.statusNote, theme.toolOk)}` : "";
	out.push(`${paintBold("Resume session", theme.question)}${tabsSuffix}${statusSuffix}`);

	const indexingTag =
		p.indexing && p.indexing.done < p.indexing.total
			? `  ${paint(`indexing ${p.indexing.done}/${p.indexing.total}…`, theme.system)}`
			: "";
	const pageTag =
		pageInfo.totalPages > 1
			? `  ${paint(`Page ${pageInfo.page + 1}/${pageInfo.totalPages}`, theme.system)}`
			: "";
	const searchText = hasQuery
		? `${paintBold("⌕ ", theme.header)}${paintBold(query, theme.assistant)}${paint("▎", theme.question)}`
		: `${paint("⌕ ", theme.system)}${paint("Type to search title, sentence, keywords, #seq, or shortcut…", theme.system)}`;
	out.push(`${searchText}${pageTag}${indexingTag}`);

	const rowWorkState = selectedRow?.workState;
	if (rowWorkState && rowWorkState.length > 0) {
		for (const line of rowWorkState) out.push(paint(line, theme.assistant));
	} else if (tab === "local" && p.workState && p.workState.length > 0) {
		out.push(paint("No work state for this session · project state:", theme.system));
		for (const line of p.workState) out.push(paint(line, theme.system));
	}
	if (activeTotal === 0 && tabs.length <= 1) {
		out.push("");
		out.push(paint("No previous sessions for this directory.", theme.system));
		out.push(paint("[esc] cancel", theme.system));
		return out;
	}

	const total = Math.max(40, (p.cols ?? width) - 2);
	const listW = Math.max(24, Math.floor(total * 0.58));
	const detailW = Math.max(20, total - listW - 1);

	const listLines: string[] = [];
	if (matches.length === 0) {
		listLines.push(
			paint(
				hasQuery
					? `No matching conversations for "${query}".`
					: tab === "external"
						? "No external conversations found."
						: tab === "all"
							? "No sessions found in other workspaces."
							: "No previous sessions for this directory.",
				theme.system,
			),
		);
		if (hasQuery) {
			listLines.push(
				paint(
					"Tips: try keywords, a phrase from chat, #seq, title:…, you:…, ai:…, or initials (e.g. nm).",
					theme.system,
				),
			);
		}
	} else {
		for (let i = pageInfo.start; i < pageInfo.end; i++) {
			const { item: s, match } = matches[i]!;
			const selected = i === pageInfo.safeSelected;
			const seq =
				s.source && s.source !== "local"
					? `@${s.source}`.padEnd(7)
					: s.seq != null
						? `#${s.seq}`.padEnd(4)
						: "    ";
			const wsBadge = tab === "all" && s.workspaceLabel ? `[${s.workspaceLabel}] ` : "";
			const date = s.date ?? "";
			const age = (s.age ?? "").padStart(4);
			const cp = s.checkpoint ? ` [${s.checkpoint}]` : "";
			const openTag = s.activeHolder ? "[open] " : "";
			const prefix = selected ? "❯ " : "  ";
			const baseLabel = s.title || s.label;
			const rowPrefix = `${prefix}${seq} ${date} ${age}  `;
			const innerBodyW = Math.max(12, listW - 4 - rowPrefix.length);

			let rowBody: string;
			if (selected && p.renaming && p.renaming.id === s.id) {
				rowBody = `[${p.renaming.draft}▎]`;
			} else if (selected && p.confirmDelete && p.confirmDelete.id === s.id) {
				const tag = "[Delete? (y/n)]";
				const maxTitle = Math.max(6, innerBodyW - tag.length - 2);
				const full = `${wsBadge}${baseLabel}`;
				const clipped = full.length > maxTitle ? `${full.slice(0, maxTitle - 1)}…` : full;
				rowBody = `${clipped}  ${tag}`;
			} else if (selected && p.confirmImport && p.confirmImport.id === s.id) {
				const tag = "[Import? (y/n)]";
				const maxTitle = Math.max(6, innerBodyW - tag.length - 2);
				const full = `${wsBadge}${baseLabel}`;
				const clipped = full.length > maxTitle ? `${full.slice(0, maxTitle - 1)}…` : full;
				rowBody = `${clipped}  ${tag}`;
			} else {
				const snippetSuffix =
					hasQuery && match.inTranscript && match.snippet ? ` · ${match.snippet}` : "";
				rowBody = `${wsBadge}${openTag}${baseLabel}${cp}${snippetSuffix}`;
			}
			listLines.push(paintSelected(`${rowPrefix}${rowBody}`, selected, theme));
		}
	}
	listLines.push("");
	const countLabel = hasQuery
		? `${matches.length} of ${activeTotal} match(es) · ${matches.length === 0 ? 0 : pageInfo.safeSelected + 1}/${matches.length}`
		: `${matches.length} session(s) · ${matches.length === 0 ? 0 : pageInfo.safeSelected + 1}/${matches.length}`;
	listLines.push(
		paint(
			pageInfo.totalPages > 1
				? `${countLabel} · Page ${pageInfo.page + 1}/${pageInfo.totalPages}`
				: countLabel,
			theme.assistant,
		),
	);

	const sel = selectedRow;
	const detailLines: string[] = [];
	if (sel) {
		detailLines.push(paintBold("Session detail", theme.header));
		detailLines.push(paint(`ID: ${sel.id.slice(0, 8)}…`, theme.system));
		if (sel.seq != null) detailLines.push(paint(`Seq: #${sel.seq}`, theme.system));
		if (sel.title) detailLines.push(paint(`Title: ${sel.title}`, theme.question));
		if (sel.workspaceLabel) {
			detailLines.push(
				paint(
					sel.source && sel.source !== "local"
						? `Source: @${sel.source} · ${sel.workspaceLabel}`
						: `Workspace: ${sel.workspaceLabel}`,
					theme.system,
				),
			);
		}
		if (sel.opened) detailLines.push(paint(`Opened: ${sel.opened}`, theme.toolOk));
		if (sel.closed) {
			detailLines.push(
				paint(
					`Closed: ${sel.closed}${sel.closeEstimated ? " ~last seen" : ""}${sel.age ? ` (${sel.age} ago)` : ""}`,
					sel.closeEstimated ? theme.system : theme.question,
				),
			);
		} else if (sel.date) {
			detailLines.push(paint(`Last seen: ${sel.date}${sel.age ? ` (${sel.age} ago)` : ""}`, theme.system));
		}
		if (sel.messages != null) {
			detailLines.push(
				paint(
					`Messages: ${sel.messages}${sel.messagesTruncated ? "+ (recent window)" : ""}`,
					theme.system,
				),
			);
		}
		if (sel.checkpoint) detailLines.push(paint(`State: ${sel.checkpoint}`, theme.question));
		if (sel.activeHolder) {
			const tty = sel.activeHolder.tty ? ` (${sel.activeHolder.tty})` : "";
			for (const line of wrapPlainWords(
				`Live: open in PID ${sel.activeHolder.pid}${tty} · selecting prompts to fork`,
				Math.max(1, detailW - 4),
			)) {
				detailLines.push(paint(line, theme.permission));
			}
		}
		if (hasQuery && selectedMatch?.match.inTranscript && selectedMatch.match.snippet) {
			const who = selectedMatch.match.source === "you" ? "you" : "assistant";
			const pos =
				selectedMatch.match.messageNumber && selectedMatch.match.messageTotal
					? ` (#${selectedMatch.match.messageNumber}/${selectedMatch.match.messageTotal})`
					: "";
			detailLines.push("");
			detailLines.push(paintBold(`Match · ${who}${pos}`, theme.question));
			for (const l of wrapPlainWords(selectedMatch.match.snippet, Math.max(1, detailW - 4))) {
				detailLines.push(paint(l, theme.assistant));
			}
		}
		detailLines.push("");
		detailLines.push(paintBold("First message", theme.assistant));
		for (const l of wrapPlainWords(sel.label, Math.max(1, detailW - 4))) {
			detailLines.push(paint(l, theme.system));
		}
		if (sel.detailLoading) {
			detailLines.push("");
			detailLines.push(paint("Loading end + recap…", theme.system));
		}
		if (sel.lastContent) {
			detailLines.push("");
			detailLines.push(paintBold("End · last message", theme.assistant));
			for (const l of wrapPlainWords(sel.lastContent, Math.max(1, detailW - 4))) {
				detailLines.push(paint(l, theme.system));
			}
		}
		if (sel.recap) {
			detailLines.push("");
			detailLines.push(paintBold("Recap", theme.question));
			for (const part of sel.recap.split("\n")) {
				for (const l of wrapPlainWords(part, Math.max(1, detailW - 4))) {
					detailLines.push(paint(l, theme.assistant));
				}
			}
		}
	} else {
		detailLines.push(paint("No session selected", theme.system));
	}

	const paneRows = Math.max(listLines.length, detailLines.length) + 2;
	const leftBox = renderBorderBox(listLines, listW, theme, { height: paneRows });
	const rightBox = renderBorderBox(detailLines, detailW, theme, { height: paneRows });
	for (let i = 0; i < leftBox.length; i++) {
		out.push(`${leftBox[i] ?? ""} ${rightBox[i] ?? ""}`);
	}
	const footerHint = p.renaming
		? "[enter] save rename · [ctrl+u] clear · [esc] cancel"
		: p.confirmDelete
			? "[enter/y] confirm delete · [esc/n] cancel"
			: p.confirmImport
				? "[enter/y] import conversation · [esc/n] cancel"
				: `[↑↓] navigate · [←→] page · [enter] ${tab === "external" ? "import" : "select"} · [F2/Ctrl+E] rename · [F4/Ctrl+D] delete${tabs.length > 1 ? " · [tab] switch tab" : ""} · [esc] ${hasQuery ? "clear search" : "close"}`;
	out.push(paint(footerHint, theme.system));
	return out;
}

/** Render the AGY-style concurrent-session fork prompt. */
export function renderSessionConflict(
	c: SessionConflictView,
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	const rule = "─".repeat(Math.max(1, Math.min(width, 64)));
	const seqPrefix = c.seq != null ? `#${c.seq} · ` : "";
	const shortId = c.id.slice(0, 8);
	const cleanLabel = c.label.replace(/\s+/g, " ").trim();
	const clippedLabel = cleanLabel.length > 52 ? `${cleanLabel.slice(0, 51)}…` : cleanLabel;
	const ttyTag = c.holderTty ? ` (${c.holderTty})` : "";
	const ageTag = c.holderStartedAt ? ` · active ${sessionAge(c.holderStartedAt)}` : "";

	out.push(paintBold("Session already open in another terminal", theme.permission));
	out.push(
		...wrapPlainWords(
			`Session ${seqPrefix}${shortId}${clippedLabel ? ` · "${clippedLabel}"` : ""} is open in PID ${c.holderPid}${ttyTag}${ageTag}.`,
			width,
		).map((row) => paint(row, theme.assistant)),
	);
	out.push(
		...wrapPlainWords(
			"Writing to the same conversation from two places can mix turns. Fork an independent copy?",
			width,
		).map((row) => paint(row, theme.system)),
	);
	out.push(paint(rule, theme.system));
	const options = [
		"Fork & continue (recommended) — independent copy with full history",
		"Attach anyway — share the same live session",
		"Cancel — stay on current session",
	];
	options.forEach((label, idx) => {
		const selected = idx === c.selected;
		const line = `${selected ? "❯ " : "  "}[${idx + 1}] ${label}`;
		out.push(
			...wrapPlainWords(line, width).map((row) =>
				selected ? paintBold(row, theme.permission) : paint(row, theme.assistant),
			),
		);
	});
	out.push(paint(rule, theme.system));
	out.push(
		...wrapPlainWords("↑/↓ or 1-3, Enter · f/y fork · a attach · Esc/n cancel", width).map((row) =>
			paint(row, theme.system),
		),
	);
	return out;
}

/** Render the fullscreen swarm inspector: title band + scrollable content. */
export function renderSwarmInspectorPanel(
	p: SwarmInspectorState,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const title = paintBold(
		"Swarms · ↑/↓ navigate · ←/→ switch · Enter inspect · d cancel · Esc back · q close",
		theme.header,
	);
	const titleLines = wrapLine(title, Math.max(1, width - 2)).map((line) =>
		renderBand(line, width, theme.question),
	);
	const cur = p.stack[p.stack.length - 1];
	const contentWidth = Math.max(20, width - 2);
	let lines: string[];
	if (!cur || cur.kind === "main") {
		lines = renderSwarmList(p.sessions, p.stack, contentWidth, p.selected);
	} else if (cur.kind === "swarm") {
		lines =
			p.detail && p.detail.id === cur.sessionId
				? renderSwarmView(p.detail, p.stack, contentWidth, p.selected)
				: [`${cur.label} · loading…`];
	} else {
		lines =
			p.detail && p.detail.id === cur.sessionId
				? renderSwarmWorker(p.detail, cur.workerIndex ?? 0, p.stack, contentWidth)
				: [`${cur.label} · loading…`];
	}
	if (p.confirmCancel) {
		lines.push(`Cancel session ${p.confirmCancel.slice(0, 8)}…? Enter confirms, Esc keeps it running.`);
	}
	const bodyHeight = Math.max(1, height - titleLines.length);
	const maxScroll = Math.max(0, lines.length - bodyHeight);
	const scroll = Math.min(Math.max(0, p.scroll), maxScroll);
	return [...titleLines, ...lines.slice(scroll, scroll + bodyHeight)];
}

/** Render the legacy full-screen session browser: title band + split panes. */
export function renderSessionPanel(
	p: SessionPanelView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const title = paintBold(
		"Sessions · ↑/↓/j/k navigate, Enter resume, d delete, / filter, Esc/q close",
		theme.header,
	);
	const titleLines = wrapLine(title, Math.max(1, width - 2)).map((line) =>
		renderBand(line, width, theme.question),
	);
	const bodyHeight = Math.max(3, height - titleLines.length);
	const gap = width >= 20 ? 1 : 0;
	const leftWidth = Math.max(4, Math.floor((width - gap) * 0.55));
	const rightWidth = Math.max(4, width - gap - leftWidth);
	const rightContentWidth = Math.max(1, rightWidth - 4);

	const matches = matchedSessionPanelItems(p);
	const hasFilter = p.filter.trim().length > 0;
	const safeIndex = Math.min(Math.max(0, p.index), Math.max(0, matches.length - 1));
	const selectedMatch = matches[safeIndex];
	const leftCapacity = Math.max(1, bodyHeight - 2);
	const showFilterLine = p.filtering || p.filter.length > 0;
	const footerRows = 1 + (showFilterLine ? 1 : 0) + (p.confirmDelete ? 1 : 0);
	const listHeight = Math.max(1, leftCapacity - footerRows - 1);
	const scrollOffset = Math.max(0, safeIndex - Math.floor(listHeight / 2));
	const visible = matches.slice(scrollOffset, scrollOffset + listHeight);
	const formatStamp = (ms: number): string => {
		const d = new Date(ms);
		return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	};
	const left: string[] = visible.map(({ item: s, match }, i) => {
		const actualIndex = scrollOffset + i;
		const selected = actualIndex === safeIndex;
		const label = s.title || extractSessionSummary(s.firstUserLine);
		const displayMs = s.closedAt ?? s.mtimeMs;
		const date = `${formatStamp(displayMs)}${s.closedAt == null ? "~" : " "}`;
		const seq = s.seq != null ? `#${s.seq}`.padEnd(4) : "    ";
		const matchHint = hasFilter && match.inTranscript && match.snippet ? ` · ${match.snippet}` : "";
		const row = `${selected ? "❯ " : "  "}${seq} ${date} ${sessionAge(displayMs).padStart(5)} ${label}${matchHint}`;
		return selected ? paintBold(row, theme.header) : paint(row, theme.prompt);
	});
	while (left.length < Math.max(0, leftCapacity - footerRows)) left.push("");
	const indexingTag =
		p.indexing && p.indexing.done < p.indexing.total
			? ` · indexing ${p.indexing.done}/${p.indexing.total}`
			: "";
	left.push(
		paint(
			p.filter
				? `${matches.length} of ${p.sessions.length} · ${matches.length === 0 ? 0 : safeIndex + 1}/${matches.length}${indexingTag}`
				: `${matches.length} session(s) · ${matches.length === 0 ? 0 : safeIndex + 1}/${matches.length}${indexingTag}`,
			theme.assistant,
		),
	);
	if (p.filtering) left.push(paint(`Filter: ${p.filter || "type word, phrase, or shortcut…"}`, theme.question));
	else if (p.filter) left.push(paint(`Filter: ${p.filter} (/ edit, Esc clear)`, theme.question));
	if (p.confirmDelete) {
		left.push(paint(`Delete session ${p.confirmDelete.slice(0, 8)}? (y/N)`, theme.toolError));
	}

	const right: string[] = [];
	if (p.detailLoading) {
		right.push(paint("Loading...", theme.prompt));
	} else if (p.detail && matches.length > 0) {
		const d = p.detail;
		right.push(paintBold("Session Detail", theme.header));
		right.push(paint(`ID: ${d.id.slice(0, 8)}...`, theme.prompt));
		if (d.title) right.push(paint(`Title: ${d.title}`, theme.question));
		if (d.openedAt != null) right.push(paint(`Opened: ${formatStamp(d.openedAt)}`, theme.prompt));
		right.push(
			paint(
				`${d.closeEstimated ? "Last seen" : "Closed"}: ${formatStamp(d.closedAt ?? d.lastSeenAt)}${d.closeEstimated ? " ~" : ""}`,
				theme.prompt,
			),
		);
		right.push(
			paint(
				`Messages: ${d.truncated ? `${d.count}+ (recent window)` : d.count}`,
				theme.prompt,
			),
		);
		right.push(
			paint(`  · ${d.assistantCount} assistant · ${d.userCount} user · ${d.toolCount} tool`, theme.prompt),
		);
		if (hasFilter && selectedMatch?.match.inTranscript && selectedMatch.match.snippet) {
			const who = selectedMatch.match.source === "you" ? "you" : "assistant";
			right.push("");
			right.push(paintBold(`Match · ${who}`, theme.question));
			for (const line of selectedMatch.match.snippet.split("\n").flatMap((part) => wrapLine(part, rightContentWidth))) {
				right.push(paint(line, theme.assistant));
			}
		}
		if (d.firstContent) {
			right.push("");
			right.push(paintBold(d.truncated ? "First loaded message" : "First message", theme.assistant));
			for (const line of d.firstContent.split("\n").flatMap((line) => wrapLine(line, rightContentWidth))) {
				right.push(paint(line, theme.prompt));
			}
		}
		if (d.lastContent) {
			right.push("");
			right.push(paintBold("End · last message", theme.assistant));
			for (const line of d.lastContent.split("\n").flatMap((part) => wrapLine(part, rightContentWidth))) {
				right.push(paint(line, theme.prompt));
			}
		}
		if (d.recap) {
			right.push("");
			right.push(paintBold("Recap", theme.question));
			for (const line of d.recap.split("\n").flatMap((part) => wrapLine(part, rightContentWidth))) {
				right.push(paint(line, theme.assistant));
			}
		}
	} else {
		right.push(paint("No session selected", theme.prompt));
	}

	const leftBox = renderBorderBox(left, leftWidth, theme, { height: bodyHeight });
	const rightBox = renderBorderBox(right, rightWidth, theme, { height: bodyHeight });
	const body = leftBox.map((line, i) => `${line}${" ".repeat(gap)}${rightBox[i] ?? ""}`);
	return [...titleLines, ...body].slice(0, height);
}
