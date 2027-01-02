// Recover the JSON value(s) from a model's free-form final message (used by the
// headless --json-schema flag). A chatty model wraps the value in reasoning, a
// preamble sentence, or a ```json fence, and sometimes restates the schema too,
// so a bare JSON.parse of the whole text fails and "the last object" can grab the
// wrong one. These helpers return every top-level JSON value, in order, so the
// caller can pick the last one that actually satisfies the target schema.

/**
 * Every top-level balanced JSON value in `text`, parsed, in left-to-right order.
 * Top-level (not innermost) so `{"a":{"b":2}}` yields the whole outer object, not
 * its `{"b":2}` child. A fenced ```json block, if present and parseable, is
 * returned as the sole candidate.
 */
function stripThinkBlocks(text: string): string {
	let open = text.indexOf("<think>");
	if (open === -1) return text;
	let out = "";
	let cursor = 0;
	while (open !== -1) {
		const close = text.indexOf("</think>", open + 7);
		if (close === -1) return cursor === 0 ? text : out + text.slice(cursor);
		out += text.slice(cursor, open);
		cursor = close + 8;
		open = text.indexOf("<think>", cursor);
	}
	return out + text.slice(cursor);
}

export function extractJsonCandidates(text: string): unknown[] {
	const t0 = stripThinkBlocks(text);
	// Prefer a fenced block if present (```json … ``` or ``` … ```).
	const firstFence = t0.indexOf("```");
	const lastFence = firstFence === -1 ? -1 : t0.lastIndexOf("```");
	const fence =
		firstFence !== -1 && lastFence > firstFence + 2
			? /```(?:json)?\s*([\s\S]*?)```/i.exec(t0)
			: null;
	if (fence?.[1]) {
		try {
			return [JSON.parse(fence[1].trim())];
		} catch {
			// not valid JSON inside the fence; fall through to the scan
		}
	}
	const t = t0.trim();
	// Whole-text parse first: a clean bare value is the common case.
	try {
		return [JSON.parse(t)];
	} catch {
		// fall through to the scan
	}
	const out: unknown[] = [];
	const len = t.length;
	const lastCurlyClose = t.lastIndexOf("}");
	const lastSquareClose = t.lastIndexOf("]");
	// Bitflags marking openers proven never to reach depth 0 starting with inStr=false.
	// Bit 1 = '{', bit 2 = '['. Lazy-allocated only when an unclosed opener hits EOF.
	let deadOpen: Uint8Array | undefined;
	let i = 0;
	while (i < len) {
		const open = t[i];
		if (open !== "{" && open !== "[") {
			i++;
			continue;
		}
		const isCurly = open === "{";
		const lastClose = isCurly ? lastCurlyClose : lastSquareClose;
		const bit = isCurly ? 1 : 2;
		if (i > lastClose || (deadOpen && (deadOpen[i]! & bit) !== 0)) {
			i++;
			continue;
		}
		const close = isCurly ? "}" : "]";
		let depth = 0;
		let inStr = false;
		let esc = false;
		let end = -1;
		// Record nested matching openers seen with inStr=false so if this scan
		// hits EOF, every still-open nested index is proven dead in O(1) later.
		const openStack: number[] = [];
		const limit = lastClose;
		for (let j = i; j <= limit; j++) {
			const c = t[j]!;
			if (inStr) {
				if (esc) esc = false;
				else if (c === "\\") esc = true;
				else if (c === '"') inStr = false;
				continue;
			}
			if (c === '"') inStr = true;
			else if (c === open) {
				depth++;
				openStack.push(j);
			} else if (c === close) {
				depth--;
				openStack.pop();
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		if (end === -1) {
			if (openStack.length > 0) {
				deadOpen ??= new Uint8Array(len);
				for (let k = 0; k < openStack.length; k++) {
					deadOpen[openStack[k]!]! |= bit;
				}
			}
			i++; // never balanced (e.g. an unclosed brace inside prose)
			continue;
		}
		try {
			out.push(JSON.parse(t.slice(i, end + 1)));
		} catch {
			// not valid JSON; skip this region
		}
		i = end + 1; // skip past this top-level region either way
	}
	return out;
}

/** The last top-level JSON value in `text`, or undefined when there is none. */
export function extractJsonValue(text: string): unknown {
	const c = extractJsonCandidates(text);
	return c.length > 0 ? c[c.length - 1] : undefined;
}
