// Pure helpers for the context-window hover popover. DOM-free so the
// breakdown rendering is unit-testable; the DOM wiring lives in app.js.

/**
 * Build the popover line list from a `/ctx --json` breakdown payload:
 * { total, threshold, pct, source, categories: { system, conversation,
 * tools, total } }. Returns an array of { label, tokens, pct, bar } rows
 * where pct/bar are relative to the category total, plus a header row.
 */
export function ctxPopoverRows(breakdown) {
	if (!breakdown || typeof breakdown !== "object") return [];
	const cat = breakdown.categories ?? {};
	const total = cat.total || breakdown.total || 0;
	const rows = [
		{
			label: "System & tools",
			tokens: cat.system ?? 0,
			total,
		},
		{
			label: "Conversation",
			tokens: cat.conversation ?? 0,
			total,
		},
		{
			label: "Tools",
			tokens: cat.tools ?? 0,
			total,
		},
	];
	return rows.map((r) => {
		const pct = total > 0 ? Math.round((r.tokens / total) * 100) : 0;
		return {
			label: r.label,
			tokens: r.tokens,
			pct,
			bar: bar(pct, 12),
		};
	});
}

/** Filled/unfilled bar of `width` cells for a percentage (0-100). */
export function bar(pct, width = 12) {
	const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
	return `${"█".repeat(filled)}${"·".repeat(width - filled)}`;
}

/** Compact token count: 12_345 -> "12.3k". */
export function formatTokens(count) {
	if (!Number.isFinite(count)) return "0";
	if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
	return `${Math.round(count)}`;
}

/** Same rough ratio the CLI's /ctx estimate uses. */
const CHARS_PER_TOKEN = 2.5;

/**
 * Context breakdown from what the app already holds, no CLI process:
 * the real context size the last run reported (`contextTokens`), split into
 * conversation (messages), tool traffic (tool inputs + results) and the rest
 * — the system prompt and tool definitions every request carries. Estimates
 * that exceed the real total (the CLI compacted older turns) are scaled down
 * so the rows always add up to the real number. Null before the first run.
 */
export function localCtxBreakdown({ contextTokens, messages = [], ledger = [] }, threshold) {
	const real = Math.round(Number(contextTokens) || 0);
	if (real <= 0) return null;
	const len = (value) => (typeof value === "string" ? value.length : value == null ? 0 : JSON.stringify(value).length);
	let conversation = 0;
	for (const message of messages) conversation += len(message?.text);
	let tools = 0;
	for (const entry of ledger) if (entry?.kind === "tool") tools += len(entry.input) + len(entry.result);
	conversation /= CHARS_PER_TOKEN;
	tools /= CHARS_PER_TOKEN;
	const shown = conversation + tools;
	if (shown > real) {
		const scale = real / shown;
		conversation *= scale;
		tools *= scale;
	}
	conversation = Math.round(conversation);
	tools = Math.round(tools);
	const system = Math.max(0, real - conversation - tools);
	return {
		total: real,
		threshold,
		pct: Math.min(100, Math.round((real / threshold) * 100)),
		source: "real",
		categories: { system, conversation, tools, total: real },
	};
}
