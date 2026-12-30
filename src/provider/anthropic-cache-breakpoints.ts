// Single chokepoint capping Anthropic `cache_control` breakpoints and applying
// two-boundary rolling conversation markers.
//
// Anthropic's Messages API allows at most 4 `cache_control` breakpoints per
// request globally across `tools` + `system` + `messages`. Exceeding 4 returns
// HTTP 400 `invalid_request_error`. At the same time, marking only the newest
// message leaves the previous turn's cached prefix dependent on Anthropic's
// bounded look-back window, which turns with many parallel tool calls can
// overrun. Marking the two newest message boundaries and passing the final
// wire body through `capAnthropicCacheBreakpoints` protects both cache hit rate
// and protocol validity.

export const ANTHROPIC_MAX_BREAKPOINTS = 4;

export interface CacheControlMark {
	type: "ephemeral";
	ttl?: string;
}

export interface AnthropicWireBody {
	tools?: unknown;
	system?: unknown;
	messages?: unknown;
}

interface Marker {
	block: Record<string, unknown>;
	prefix: number;
	pinned: boolean;
	inMessages: boolean;
}

function weigh(x: unknown): number {
	if (x && typeof x === "object") {
		const o = x as Record<string, unknown>;
		if (typeof o.text === "string") return o.text.length;
		if (typeof o.content === "string") return o.content.length;
	}
	if (typeof x === "string") return x.length;
	try {
		return JSON.stringify(x).length;
	} catch {
		return 0;
	}
}

function hasCacheControl(o: Record<string, unknown>): boolean {
	const cc = o.cache_control;
	return !!cc && typeof cc === "object";
}

function isPinned(o: Record<string, unknown>): boolean {
	const cc = o.cache_control;
	return !!cc && typeof cc === "object" && (cc as Record<string, unknown>).ttl != null;
}

/** Collect all blocks carrying `cache_control` in Anthropic wire order: tools -> system -> messages. */
function collectMarkers(body: AnthropicWireBody): Marker[] {
	const markers: Marker[] = [];
	let prefix = 0;
	let inMessages = false;

	const visit = (block: unknown): void => {
		prefix += weigh(block);
		if (!block || typeof block !== "object") return;
		const o = block as Record<string, unknown>;
		if (hasCacheControl(o)) {
			markers.push({ block: o, prefix, pinned: isPinned(o), inMessages });
		}
	};

	if (Array.isArray(body.tools)) {
		for (const tool of body.tools) visit(tool);
	}
	if (Array.isArray(body.system)) {
		for (const block of body.system) visit(block);
	}
	if (Array.isArray(body.messages)) {
		inMessages = true;
		for (const msg of body.messages) {
			const content = (msg as Record<string, unknown> | null)?.content;
			if (typeof content === "string") {
				prefix += content.length;
				continue;
			}
			if (Array.isArray(content)) {
				for (const block of content) visit(block);
			}
		}
	}

	return markers;
}

function markMessageTail(
	msg: { role: string; content: string | Record<string, unknown>[] } | undefined,
	makeMark: () => CacheControlMark,
): boolean {
	if (!msg) return false;
	if (Array.isArray(msg.content) && msg.content.length > 0) {
		for (let i = msg.content.length - 1; i >= 0; i -= 1) {
			const blk = msg.content[i];
			if (!blk || typeof blk !== "object") continue;
			// Anthropic rejects cache_control on empty text or thinking blocks.
			if (blk.type === "thinking" || blk.type === "redacted_thinking") continue;
			if (blk.type === "text" && typeof blk.text === "string" && blk.text.length === 0) continue;
			blk.cache_control = makeMark();
			return true;
		}
		return false;
	}
	if (typeof msg.content === "string" && msg.content.length > 0) {
		msg.content = [{ type: "text", text: msg.content, cache_control: makeMark() }];
		return true;
	}
	return false;
}

/**
 * Anchor the latest request and keep the previous request within reach.
 */
export function applyRollingMessageCacheBreakpoints(
	messages: { role: string; content: string | Record<string, unknown>[] }[],
	makeMark: () => CacheControlMark,
): void {
	if (!Array.isArray(messages) || messages.length === 0) return;
	let marked = 0;
	for (let i = messages.length - 1; i >= 0 && marked < 2; i -= 1) {
		const msg = messages[i]!;
		// The previous request ended before the assistant response. A marker
		// on its last block only looks back 19 more positions, so for a wide
		// response reuse the previous request boundary directly.
		if (marked === 1 && msg.role === "assistant" && Array.isArray(msg.content) &&
			msg.content.length >= 20 && messages[i - 1]?.role === "user" &&
			markMessageTail(messages[i - 1], makeMark)) {
			break;
		}
		if (markMessageTail(msg, makeMark)) {
			marked += 1;
		}
	}
}

/**
 * Enforce Anthropic's global `cache_control` breakpoint limit in place.
 *
 * When over budget, preserves in priority order up to `effectiveLimit`:
 *   1. First marker (anchors the fully-static tools/system prefix)
 *   2. Last marker (deepest conversation prefix for the next turn)
 *   3. Second-newest marker inside `messages` (previous turn's cached boundary)
 *   4. Explicitly pinned (`ttl`) markers when only a subset is pinned
 *   5. Remaining slots filled by widest cumulative wire-prefix gap
 *
 * Guarantees the surviving marker count is ALWAYS `<= effectiveLimit`, even
 * when every marker carries `ttl: "1h"` (native api.anthropic.com).
 */
export function capAnthropicCacheBreakpoints(
	body: AnthropicWireBody,
	limit: number = ANTHROPIC_MAX_BREAKPOINTS,
): number {
	if (!body || typeof body !== "object") return 0;
	const effectiveLimit =
		typeof limit === "number" && Number.isFinite(limit) && limit >= 0
			? Math.floor(limit)
			: ANTHROPIC_MAX_BREAKPOINTS;

	const markers = collectMarkers(body);
	if (markers.length <= effectiveLimit) return markers.length;

	const kept = new Set<number>();
	const addIfRoom = (idx: number): void => {
		if (idx >= 0 && idx < markers.length && kept.size < effectiveLimit) {
			kept.add(idx);
		}
	};

	if (effectiveLimit > 0) {
		// 1. Anchor static prefix + 2. Deepest conversation prefix
		addIfRoom(0);
		addIfRoom(markers.length - 1);

		// 3. Second-newest marker inside messages (protects parallel tool-call look-back)
		let msgSeen = 0;
		for (let i = markers.length - 1; i >= 0 && kept.size < effectiveLimit; i -= 1) {
			if (!markers[i]!.inMessages) continue;
			msgSeen += 1;
			if (msgSeen === 2) {
				addIfRoom(i);
				break;
			}
		}

		// 4. Subset-pinned (`ttl`) markers: only prioritize when caller pinned a strict
		// subset (if all markers carry ttl: "1h", fall straight to gap-based selection).
		const pinnedCount = markers.reduce((n, m) => n + (m.pinned ? 1 : 0), 0);
		const preferPinned = pinnedCount > 0 && pinnedCount < markers.length;

		const pickWidestGap = (onlyPinned: boolean): boolean => {
			let bestIdx = -1;
			let bestScore = -1;
			const sortedKept = Array.from(kept).sort((a, b) => a - b);
			for (let i = 0; i < markers.length; i += 1) {
				if (kept.has(i)) continue;
				if (onlyPinned && !markers[i]!.pinned) continue;
				const p = markers[i]!.prefix;
				let left = 0;
				let right = markers[markers.length - 1]!.prefix;
				for (const k of sortedKept) {
					const kp = markers[k]!.prefix;
					if (kp <= p && kp > left) left = kp;
					if (kp >= p && kp < right) right = kp;
				}
				const score = Math.min(p - left, right - p);
				if (score > bestScore) {
					bestScore = score;
					bestIdx = i;
				}
			}
			if (bestIdx === -1) return false;
			kept.add(bestIdx);
			return true;
		};

		if (preferPinned) {
			while (kept.size < effectiveLimit && pickWidestGap(true)) {
				/* fill with pinned markers first */
			}
		}

		// 5. Fill any remaining slots by widest prefix-weight partition
		while (kept.size < effectiveLimit && pickWidestGap(false)) {
			/* fill remaining slots */
		}
	}

	for (let i = 0; i < markers.length; i += 1) {
		if (!kept.has(i)) {
			delete markers[i]!.block.cache_control;
		}
	}

	return kept.size;
}

/** Count all `cache_control` markers currently present on an Anthropic wire body. */
export function countAnthropicCacheBreakpoints(body: AnthropicWireBody): number {
	return collectMarkers(body).length;
}
