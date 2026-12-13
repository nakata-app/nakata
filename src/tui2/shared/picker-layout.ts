// Pure picker windowing and labels, shared by legacy and immediate-mode UI.
import { detectProviderType } from "../../provider/model-catalog.ts";

const PROVIDER_LABELS: Record<string, string> = {
	deepseek: "DeepSeek",
	minimax: "MiniMax",
	anthropic: "Anthropic",
	glm: "GLM",
	experiential: "Experiential",
	nvidia: "NVIDIA NIM",
	cloudflare: "Cloudflare",
	openai: "OpenAI",
	gemini: "Gemini",
	openrouter: "OpenRouter",
	moonshot: "Moonshot",
	ollama: "Ollama Cloud",
	oauth: "OAuth",
	zenith: "Zenith",
	xai: "xAI",
	custom: "Other",
};

/** Keep provider identity visible without regrouping/reordering picker rows. */
export function providerDisplayName(model: string): string {
	const type = detectProviderType(model);
	return PROVIDER_LABELS[type] ?? type;
}

/**
 * Pure, platform-independent picker windowing. Given the visible terminal row
 * count, the model list, and the highlighted index, return the [start, end)
 * slice to render. The rendered height is model rows + one provider-header row
 * per group that starts inside the window + up/down indicator rows; this keeps
 * that total within `rows` and always keeps the selection visible. Having no
 * dependency on the runtime terminal means Linux, macOS, and Windows (including
 * the stdout.rows === undefined fallback) compute the exact same window.
 */
// Below this terminal height the model picker drops its description sentence.
// The description costs 2-3 wrapped rows; on a short viewport that is exactly
// what pushes the minimum picker (chrome + a few model rows + the composer /
// tip / statusline below it) past the screen edge, where the alt-screen diff
// renderer can no longer clear scrolled-off rows and leaves fused leftovers.
// Both computePickerWindow (budget) and the picker JSX (render) read this so
// they stay in lockstep.
export const PICKER_DESCRIPTION_MIN_ROWS = 20;

export function computePickerWindow(
	rows: number | undefined,
	models: readonly string[],
	selectedIndex: number,
	columns?: number,
): { start: number; end: number } {
	const n = models.length;
	if (n === 0) return { start: 0, end: 0 };
	const sel = Math.max(0, Math.min(selectedIndex, n - 1));

	// Budget the number of VISIBLE LINES, not the number of models. A line is
	// spent on every model row, on every provider header that renders inside the
	// window, and on each "N more" indicator. Sizing by model count (and then
	// subtracting headers afterwards) is what made the old picker jump: the
	// header count depends on where the window lands, so the two never converged.
	// Reserve enough lines that the smallest sensible window (one model row,
	// its forced header, and both "N more" indicators) always fits (4 lines).
	// Below that a picker cannot render without hiding the selection, so 4 is
	// the floor even on absurdly short terminals.
	//
	// The chrome ABOVE the list (title, description, search box, hint) is not a
	// fixed 9 lines: on a narrow terminal the description and hint sentences
	// WRAP to multiple lines, so the real reservation grows as `columns` shrinks.
	// A fixed 9 under-reserves on narrow widths, the list overflows the terminal,
	// and the diff renderer leaves stale rows (headers fused onto model rows,
	// models dropping out on scroll). Measure the wrapped height of the two
	// variable-length sentences from the real inner width so the budget matches
	// what App.tsx actually draws at this width.
	const innerWidth = Math.max(1, (columns ?? 80) - 4); // border(2) + paddingX(2)
	// Wrapped line count for a sentence of `len` cells at `innerWidth`.
	const wrapLines = (len: number): number =>
		Math.max(1, Math.ceil(len / innerWidth));
	// Fixed rows this window must yield that are NOT model rows. The old value
	// (7) counted only the picker's own header chrome and, worse, undercounted
	// it: in the alt-screen render path (SVELKA_ALTSCREEN unset, the default),
	// the picker shares the viewport with the composer/tip/statusline BELOW it,
	// and those rows were never reserved. On a 24-row terminal that let the list
	// claim 4 rows too many, so the whole picker overflowed the viewport; the
	// alt-screen diff renderer cannot clear rows that scrolled past the viewport
	// edge, leaving fused/overlapping leftovers ("↑ 18 morec cancel", the bottom
	// border landing on the tip line). Reserve every non-list row explicitly:
	//   picker border (top+bottom)        = 2
	//   title "Select model"              = 1
	//   blank under title                 = 1
	//   search box (round border, empty)  = 2
	//   blank under search box            = 1
	//   below-picker UI: tip(up to 2) + blank + statusline + trailing blank = 5
	// (description and hint are added separately via wrapLines, since they wrap.)
	// The below-UI value is measured from the real frame: with the picker open
	// the viewport still shows the 2-line tip, a blank, the statusline, and a
	// trailing blank between the picker's bottom border and the tip. Reserving
	// only 4 left the list one row too tall, so its top "↑ N more" indicator
	// fused onto the first provider header ("GLM 21 more") on a short terminal.
	const fixedChrome = 2 + 1 + 1 + 2 + 1 + 5; // = 12
	// These two mirror the literal strings App.tsx renders above the list.
	// On a SHORT terminal the description is dropped by the render path (see the
	// PICKER_DESCRIPTION_MIN_ROWS gate in the JSX): its 2-3 wrapped lines are the
	// difference between the minimum picker fitting the viewport or overflowing
	// it. The budget must drop the same rows in lockstep, or it would reserve
	// space for a description that is not drawn (leaving a gap) or vice-versa.
	const showDescription = (rows ?? 24) >= PICKER_DESCRIPTION_MIN_ROWS;
	const descriptionLen = showDescription
		? "Switches this session and sets the default for new sessions; other open sessions are unaffected."
				.length
		: 0;
	const hintLen = "↑/↓ move · type to search · Enter select · Esc cancel"
		.length;
	// wrapLines(0) is 1, but a hidden description draws ZERO rows, so add the
	// wrapped description height only when it is actually shown.
	const chromeRows =
		fixedChrome +
		(showDescription ? wrapLines(descriptionLen) : 0) +
		wrapLines(hintLen);
	// Floor at 2 (the selected model row + its forced header), not 4. The old
	// floor of 4 was the last overflow source on a short viewport: when
	// rows - chromeRows dropped below 4 the budget snapped UP to 4, so the growth
	// loop packed 4 list rows plus the two scroll indicators (linesFor counts
	// those) into a space that only held ~3, and the top "↑ N more" indicator
	// fused onto the first provider header ("GLM 21 more"). A floor of 2 keeps the
	// selection visible while letting the list shrink enough to actually fit.
	const lineBudget = Math.max(2, (rows ?? 24) - chromeRows);

	// Does model i start a new provider group (a real header, independent of
	// windowing)? Row 0 always does.
	const isGroupStart = (i: number): boolean =>
		i === 0 ||
		detectProviderType(models[i]!) !== detectProviderType(models[i - 1]!);

	// Header rows the RENDERER draws for a given [start,end) window. This mirrors
	// App.tsx exactly: the first visible row always gets a header (its real
	// header may have scrolled off), and inside the window only true group
	// starts get one. Must stay in lockstep with the render loop.
	const headerRows = (start: number, end: number): number => {
		if (end <= start) return 0;
		let count = 1; // first visible row always carries a header
		for (let i = start + 1; i < end; i++) if (isGroupStart(i)) count++;
		return count;
	};

	// Total rendered lines for a window, including the up/down indicators.
	const linesFor = (start: number, end: number): number =>
		end -
		start +
		headerRows(start, end) +
		(start > 0 ? 1 : 0) +
		(end < n ? 1 : 0);

	// Grow a window outward from the selected row, one model at a time, always
	// taking the side that keeps the selection roughly centered, and stop before
	// the line budget is exceeded. Growing by model (and re-measuring lines after
	// each step) means a header entering the window is accounted for immediately,
	// so the visible set changes by at most one row per scroll step (no jumps),
	// no overflow, selection always inside.
	let start = sel;
	let end = sel + 1;
	// The selected row alone (row + its forced header) must fit; if even that is
	// over budget we still show it (better a 1-line overflow than a hidden
	// selection), which only happens at absurdly small terminal sizes.
	while (true) {
		const canUp = start > 0;
		const canDown = end < n;
		if (!canUp && !canDown) break;

		// Prefer balancing: extend the shorter side first so the selection stays
		// near the middle. Ties and edges fall back to whichever side is open.
		const preferUp = canUp && (!canDown || sel - start <= end - 1 - sel);

		const tryStart = preferUp ? start - 1 : start;
		const tryEnd = preferUp ? end : end + 1;
		if (linesFor(tryStart, tryEnd) > lineBudget) {
			// This side would overflow; try the other side once, else stop.
			const altStart = preferUp ? start : start - 1;
			const altEnd = preferUp ? end + 1 : end;
			const altOpen = preferUp ? canDown : canUp;
			if (altOpen && linesFor(altStart, altEnd) <= lineBudget) {
				start = altStart;
				end = altEnd;
				continue;
			}
			break;
		}
		start = tryStart;
		end = tryEnd;
	}

	return { start, end };
}

/**
 * Pure highlight-movement for the model picker. `move` is a relative step
 * (±1 for arrow/wheel/Ctrl-P/N, ±10 for PageUp/Down) or one of the absolute
 * anchors "home"/"end". Always returns a valid index for a list of `length`
 * rows (0 when empty), so the highlight can always reach row 0 (the DeepSeek
 * group) and the last row regardless of which key produced the event.
 */
export function movePickerIndex(
	current: number,
	length: number,
	move: number | "home" | "end",
): number {
	if (length <= 0) return 0;
	const last = length - 1;
	if (move === "home") return 0;
	if (move === "end") return last;
	return Math.max(0, Math.min(last, current + move));
}
