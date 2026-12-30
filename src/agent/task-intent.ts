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

export interface TaskConstraintRule {
	blockedPaths: string[];
	blockedActions: Array<"deploy" | "push" | "publish" | "rm_rf">;
}

function stripQuotes(value: string): string {
	return value.replace(/^[`"']+|[`"']+$/g, "").replace(/^\.\//, "").trim();
}

function normalizeRulePath(value: string): string {
	return stripQuotes(value).replace(/\\/g, "/").toLowerCase();
}

const RULE_KEYWORD_RE =
	/\b(?:do not|don't|never|must not|dokunma|değiştirme|düzenleme|silme|yazma|deploy|push|yay[ıi]nlama|publish|rm\s+-rf)\b/iu;
const PATH_PROHIBITION_EN =
	/\b(?:do not|don't|never|must not)\s+(?:touch|edit|modify|write(?:\s+to)?|change|delete|remove|overwrite)\s+(?:the\s+file\s+)?([^\s`"']*[`"']?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,12}[`"']?)/giu;
const PATH_TOKEN_RE = /^[`"']?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,12}[`"']?$/u;
const TR_VERB_RE = /^(?:asla|kesinlikle|sakın)?$/u;
const TR_FORBID_VERB_RE = /^(?:dokunma|değiştirme|düzenleme|silme|yazma)[.,!;:]*$/u;

function extractTurkishProhibitedPaths(line: string, into: Set<string>): void {
	const words = line.split(/\s+/);
	for (let i = 1; i < words.length; i++) {
		if (!TR_FORBID_VERB_RE.test(words[i]!)) continue;
		const candidate = words[i - 1]!.replace(/['\u2019][aeıiuü]?(?:y[aeıiuü]?)?$/iu, "");
		if (PATH_TOKEN_RE.test(candidate)) {
			const norm = normalizeRulePath(candidate);
			if (norm && !norm.startsWith("http")) into.add(norm);
		}
		if (i >= 2 && TR_VERB_RE.test(words[i - 1]!.toLowerCase())) {
			const prevCandidate = words[i - 2]!.replace(/['\u2019][aeıiuü]?(?:y[aeıiuü]?)?$/iu, "");
			if (PATH_TOKEN_RE.test(prevCandidate)) {
				const norm = normalizeRulePath(prevCandidate);
				if (norm && !norm.startsWith("http")) into.add(norm);
			}
		}
	}
}

/**
 * Extract durable, deterministic task-scoped prohibitions from non-quoted,
 * non-question user messages (Cyrene rule archive). Later explicit user
 * lift/change turns clear prior prohibitions when superseded.
 */
export function extractTaskRules(messages: readonly ConversationMessage[]): TaskConstraintRule {
	const blockedPaths = new Set<string>();
	const blockedActions = new Set<"deploy" | "push" | "publish" | "rm_rf">();

	for (const m of messages) {
		if (m.type !== "user" || typeof m.content !== "string") continue;
		// Bound scan length so oversized pasted logs/code blobs remain O(1).
		const clean = userRequestText(m.content.slice(0, 4096)).trim();
		const line = clean.split("\n", 1)[0]?.trim() ?? "";
		if (!line || /^[>`]/.test(line) || line.endsWith("?")) continue;

		const folded = clean.replaceAll("İ", "i").toLowerCase();
		if (redirect.test(folded.split("\n", 1)[0] ?? "")) {
			blockedPaths.clear();
			blockedActions.clear();
		}
		if (!RULE_KEYWORD_RE.test(folded)) continue;

		PATH_PROHIBITION_EN.lastIndex = 0;
		for (let match = PATH_PROHIBITION_EN.exec(clean); match; match = PATH_PROHIBITION_EN.exec(clean)) {
			const raw = stripQuotes(match[1] ?? "");
			const normalized = normalizeRulePath(raw);
			if (normalized && !normalized.startsWith("http") && PATH_TOKEN_RE.test(raw)) {
				blockedPaths.add(normalized);
			}
		}
		for (const rawLine of clean.split("\n")) {
			extractTurkishProhibitedPaths(rawLine.trim(), blockedPaths);
		}

		if (/\b(?:do not|don't|never|must not)\s+deploy\b|\bdeploy\s+etme\b/u.test(folded)) {
			blockedActions.add("deploy");
		}
		if (/\b(?:do not|don't|never|must not)\s+(?:git\s+)?push\b|\bpush\s*(?:lama|etme)\b/u.test(folded)) {
			blockedActions.add("push");
		}
		if (/\b(?:do not|don't|never|must not)\s+publish\b|\byay[ıi]nlama\b/u.test(folded)) {
			blockedActions.add("publish");
		}
		if (/\b(?:do not|don't|never|must not)\s+rm\s+-rf\b/u.test(folded)) {
			blockedActions.add("rm_rf");
		}
	}

	return {
		blockedPaths: [...blockedPaths],
		blockedActions: [...blockedActions],
	};
}

const MUTATING_PATH_TOOLS = new Set([
	"write", "edit", "multiedit", "notebookedit", "delete", "remove", "move",
]);
const SHELL_EXEC_TOOLS = new Set(["bash", "shell", "executecommand", "runcommand"]);

function collectInputPaths(value: unknown, out: string[] = []): string[] {
	if (!value || typeof value !== "object") return out;
	if (Array.isArray(value)) {
		for (const item of value) collectInputPaths(item, out);
		return out;
	}
	const record = value as Record<string, unknown>;
	for (const [k, v] of Object.entries(record)) {
		if (/^(?:file_?path|path|target_?file|notebook_?path|destination|to|src)$/i.test(k) && typeof v === "string") {
			out.push(v);
		} else if (k === "paths" && Array.isArray(v)) {
			for (const p of v) if (typeof p === "string") out.push(p);
		} else if (typeof v === "object" && v !== null) {
			collectInputPaths(v, out);
		}
	}
	return out;
}

/**
 * Verify FINAL normalized/post-hook tool arguments against the task's Cyrene
 * rule archive before execution. Never blocks pure read/search calls.
 */
export function checkTaskRuleViolation(
	rules: TaskConstraintRule | undefined,
	toolName: string,
	input: Record<string, unknown> | undefined,
): string | null {
	if (!rules || (!rules.blockedPaths.length && !rules.blockedActions.length)) return null;
	if (!input || typeof input !== "object") return null;

	const toolKey = toolName.trim().toLowerCase();
	if (MUTATING_PATH_TOOLS.has(toolKey) && rules.blockedPaths.length > 0) {
		for (const candidate of collectInputPaths(input)) {
			const norm = normalizeRulePath(candidate);
			if (!norm) continue;
			for (const forbidden of rules.blockedPaths) {
				if (norm === forbidden || norm.endsWith(`/${forbidden}`)) {
					return `Blocked by Cyrene task rule: user prohibited modifying '${forbidden}' (got '${candidate}').`;
				}
			}
		}
	}

	if (SHELL_EXEC_TOOLS.has(toolKey)) {
		const cmd =
			typeof input.command === "string"
				? input.command
				: typeof input.cmd === "string"
					? input.cmd
					: "";
		if (cmd) {
			const lowerCmd = cmd.toLowerCase();
			if (rules.blockedActions.includes("push") && /\bgit\s+push\b/i.test(cmd)) {
				return "Blocked by Cyrene task rule: user prohibited 'git push'.";
			}
			if (rules.blockedActions.includes("publish") && /\b(?:npm|bun|pnpm|yarn|cargo|twine|gem)\s+publish\b/i.test(cmd)) {
				return "Blocked by Cyrene task rule: user prohibited package publishing.";
			}
			if (rules.blockedActions.includes("deploy") && /\b(?:wrangler|vercel|netlify|flyctl|railway|heroku|terraform)\s+(?:deploy|apply)\b|\bkubectl\s+apply\b/i.test(cmd)) {
				return "Blocked by Cyrene task rule: user prohibited deployment commands.";
			}
			if (rules.blockedActions.includes("rm_rf") && /\brm\s+-[^\n]*r[^\n]*f|\brm\s+-[^\n]*f[^\n]*r/i.test(cmd)) {
				return "Blocked by Cyrene task rule: user prohibited 'rm -rf'.";
			}
			for (const forbidden of rules.blockedPaths) {
				if (
					/\b(?:rm|mv|cp|tee|sed\s+-i|truncate|chmod|chown)\b|>{1,2}/i.test(cmd) &&
					lowerCmd.includes(forbidden)
				) {
					return `Blocked by Cyrene task rule: shell command targets prohibited path '${forbidden}'.`;
				}
			}
		}
	}

	return null;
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
