// Pure state for the agent-question card (AskUserQuestion over --ask-stdin).
// The CLI emits {"type":"ask_user", id, question, header, options,
// multiSelect}; the card collects a choice and app.js sends it back with
// invoke("answer_question"). Kept DOM-free so it is unit-testable; the
// interaction model follows the workbench prototype (1-9 picks, arrows move,
// Enter submits, Esc dismisses) plus multi-select toggling.

/** Build card state from an ask_user stream event, or null if malformed. */
export function askFromEvent(event, runId) {
	if (!event || event.type !== "ask_user" || typeof event.id !== "string") {
		return null;
	}
	const options = Array.isArray(event.options)
		? event.options
				.filter((o) => o && typeof o.label === "string" && o.label.trim())
				.map((o) => ({
					label: o.label,
					description: typeof o.description === "string" ? o.description : "",
				}))
		: [];
	if (options.length === 0) return null;
	return {
		runId: runId ?? null,
		id: event.id,
		question: String(event.question ?? ""),
		header: typeof event.header === "string" ? event.header : "",
		options,
		multi: event.multiSelect === true,
		sel: 0,
		picked: [],
	};
}

/** Move the highlighted option, clamped to the list. */
export function moveSelection(ask, delta) {
	const sel = Math.max(0, Math.min(ask.options.length - 1, ask.sel + delta));
	return sel === ask.sel ? ask : { ...ask, sel };
}

/** Toggle an option in multi-select mode (no-op for single-select). */
export function togglePick(ask, index) {
	if (!ask.multi || index < 0 || index >= ask.options.length) return ask;
	const picked = ask.picked.includes(index)
		? ask.picked.filter((i) => i !== index)
		: [...ask.picked, index].sort((a, b) => a - b);
	return { ...ask, sel: index, picked };
}

/**
 * The labels to send. Single-select answers with `index` (or the highlighted
 * option); multi-select answers with every picked option, or the highlighted
 * one when nothing has been picked yet.
 */
/**
 * The answers to send when the user typed their own: a single-choice question
 * takes the text alone; a multi-select adds it to the options they ticked.
 * Blank text changes nothing.
 */
export function withOwnAnswer(ask, text) {
	const own = String(text ?? "").trim();
	if (!own) return answersFor(ask);
	if (!ask.multi) return [own];
	return [...ask.picked.map((i) => ask.options[i].label), own];
}

export function answersFor(ask, index = ask.sel) {
	if (!ask.multi) return [ask.options[index]?.label].filter(Boolean);
	const chosen = ask.picked.length > 0 ? ask.picked : [ask.sel];
	return chosen.map((i) => ask.options[i].label);
}

/**
 * Map a key press to an action: { submit: string[] } | { dismiss: true } |
 * { next: ask } (state change) | null (not ours).
 */
export function keyAction(ask, key) {
	if (key === "Escape") return { dismiss: true };
	if (key === "Enter") return { submit: answersFor(ask) };
	if (key === "ArrowDown") return { next: moveSelection(ask, 1) };
	if (key === "ArrowUp") return { next: moveSelection(ask, -1) };
	if (key === " " && ask.multi) return { next: togglePick(ask, ask.sel) };
	if (/^[1-9]$/.test(key)) {
		const index = Number(key) - 1;
		if (index >= ask.options.length) return null;
		return ask.multi
			? { next: togglePick(ask, index) }
			: { submit: answersFor(ask, index) };
	}
	return null;
}

/**
 * The CLI asks permission as a plain question: "Allow <Tool>?\n<json input>"
 * (the JSON capped at 400 chars, so it may be cut). Pull it apart so the card
 * can show the tool, what it will do and why — not a raw JSON blob.
 * Returns null when the ask is not a permission prompt.
 */
export function parsePermission(ask) {
	if (!ask || ask.header !== "Permission") return null;
	const m = String(ask.question).match(/^Allow ([A-Za-z0-9_.:-]+)\?\s*\n?([\s\S]*)$/);
	if (!m) return null;
	const tool = m[1];
	// "\n\nWhy: …" after the JSON says why this call asks despite the allow
	// list. JSON.stringify never emits a raw newline, so the split is safe.
	const [body, ...whyParts] = m[2].split("\n\nWhy: ");
	const why = whyParts.join("\n\nWhy: ").trim();
	const raw = body.trim();
	let input = null;
	let truncated = false;
	try {
		input = raw ? JSON.parse(raw) : {};
	} catch {
		truncated = raw.length >= 380;
		input = {};
		// Salvage the string fields that matter from a cut-off JSON.
		for (const key of ["command", "description", "file_path", "path", "url", "query", "pattern", "prompt", "notebook_path"]) {
			const f = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`));
			if (f) {
				try {
					input[key] = JSON.parse(`"${f[1]}"`);
				} catch {
					input[key] = f[1];
				}
			}
		}
		const t = raw.match(/"timeout"\s*:\s*(\d+)/);
		if (t) input.timeout = Number(t[1]);
	}
	const detail =
		input.command ?? input.file_path ?? input.notebook_path ?? input.url ?? input.query ?? input.pattern ?? input.path ?? input.prompt ?? "";
	const kind = input.command !== undefined ? "command" : input.file_path || input.notebook_path || input.path ? "file" : input.url ? "url" : input.query || input.pattern ? "query" : "other";
	const meta = [];
	if (Number.isFinite(input.timeout)) {
		const s = Math.round(input.timeout / 1000);
		meta.push(`timeout ${s >= 60 ? `${Math.round(s / 60)} min` : `${s}s`}`);
	}
	if (input.run_in_background) meta.push("background");
	if (typeof input.old_string === "string") meta.push("edit");
	if (typeof input.content === "string") meta.push(`${input.content.split("\n").length} lines`);
	return { tool, input, detail: String(detail), kind, description: typeof input.description === "string" ? input.description : "", meta, truncated, raw, why };
}
