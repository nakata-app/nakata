import type { ConversationMessage } from "../types/core.ts";
import { userRequestText } from "./user-request.ts";
import { CHARS_PER_TOKEN } from "./compaction-trim.ts";

const acknowledgement = /^(?:devam(?: et)?|go|continue|keep going|evet|tamam|olur|ok(?:ay)?|yes|başla|ilerle(?:yelim)?)[.!…]*$/u;
const redirect = /^(?:düzeltme|correction|yeni hedef|asıl hedef|new goal|instead|vazgeçtim|plan değişti|change of plan|hayır)(?:[,:.\s]|$)|(?:^|\s)(?:iptal et|yerine|cancel the|switch to|instead of)(?:[,.!\s]|$)/u;
const constraint = /(?:^|[,:;\s])(?:sadece|yalnızca|kesinlikle|asla|dokunma|değiştirme|silme|yayınlama|yayımlama|gönderme|yapma|kullanma|deploy etme|do not|don't|never|must not|only|without permission)(?:[.,!:\s]|$)/u;

function kindOf(text: string) {
	// Ignore generated appendices and avoid scanning large logs or fenced examples.
	const request = userRequestText(text.slice(0, 512)).trim().replaceAll("İ", "i").toLowerCase();
	const line = request.split("\n", 1)[0]!;
	if (!line || /^[>`]/.test(line) || line.endsWith("?")) return "task";
	if (acknowledgement.test(request)) return "ack";
	if (redirect.test(line)) return "change";
	if (constraint.test(line)) return "rule";
	return "task";
}

/** Return original references. Both summary paths replay them in chronological order. */
export function recentUserTurns(messages: ConversationMessage[], budget = 3200): Set<ConversationMessage> {
	const keep = new Set<ConversationMessage>();
	const slots = { change: 2, rule: 3, task: 3, ack: 1 };
	const candidates: Record<keyof typeof slots, ConversationMessage[]> = { change: [], rule: [], task: [], ack: [] };
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.type !== "user" || m.images?.length || m.content.length > budget * CHARS_PER_TOKEN) continue;
		const kind = kindOf(m.content);
		if (candidates[kind].length < slots[kind]) candidates[kind].push(m);
	}
	for (const kind of ["change", "rule", "task", "ack"] as const) {
		for (const m of candidates[kind]) {
			const cost = Math.ceil(m.content.length / CHARS_PER_TOKEN) + 16;
			if (cost > budget) continue;
			budget -= cost;
			keep.add(m);
		}
	}
	return keep;
}

const revision = "[User scope update: this replaces conflicting earlier requests or summaries. Keep unrelated constraints. Later user changes still apply.]\n";
export const revisionTokens = Math.ceil(revision.length / CHARS_PER_TOKEN) + 1;

export function latestRevision(messages: ConversationMessage[]) {
	return messages.findLastIndex(m => m.type === "user" && kindOf(m.content) === "change");
}

/** Label only the provider copy. Never move user text into a system message. */
export function projectRevision(messages: ConversationMessage[], index = latestRevision(messages)): ConversationMessage[] {
	if (index < 0) return messages;
	const out = messages.slice();
	const m = out[index]!;
	out[index] = { ...m, content: revision + m.content };
	return out;
}

/**
 * Append-only revision projection for prefix-stable KV caching: tags every
 * scope-change user turn monotonically so an earlier tagged message never
 * loses its prefix (invalidating the KV cache) when a later revision arrives.
 * The revision header itself states "Later user changes still apply."
 */
export function projectRevisionsPrefixStable(messages: ConversationMessage[]): ConversationMessage[] {
	let out: ConversationMessage[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.type !== "user" || kindOf(m.content) !== "change") continue;
		if (m.content.startsWith(revision)) continue;
		out ??= messages.slice();
		out[i] = { ...m, content: revision + m.content };
	}
	return out ?? messages;
}
