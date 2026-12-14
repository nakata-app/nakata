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
export function extractJsonCandidates(text: string): unknown[] {
	const t0 = text.replace(/<think>[\s\S]*?<\/think>/g, "");
	// Prefer a fenced block if present (```json … ``` or ``` … ```).
	const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t0);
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
	let i = 0;
	while (i < t.length) {
		const open = t[i];
		if (open !== "{" && open !== "[") {
			i++;
			continue;
		}
		const close = open === "{" ? "}" : "]";
		let depth = 0;
		let inStr = false;
		let esc = false;
		let end = -1;
		for (let j = i; j < t.length; j++) {
			const c = t[j]!;
			if (inStr) {
				if (esc) esc = false;
				else if (c === "\\") esc = true;
				else if (c === '"') inStr = false;
				continue;
			}
			if (c === '"') inStr = true;
			else if (c === open) depth++;
			else if (c === close) {
				depth--;
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		if (end === -1) {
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
