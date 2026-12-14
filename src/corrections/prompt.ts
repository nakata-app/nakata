import { preferenceTextIsSafe } from "./compiler.ts";
import { CONTROL_LANGUAGE } from "./observer.ts";
import { readCorrectionState } from "./store.ts";
import type { BehaviorCode, CorrectionCandidate, RenderCorrectionPromptOptions, StyleAtom } from "./types.ts";

const SAFE_BEHAVIOR_TEXT: Record<BehaviorCode, string> = {
	"verify-before-claim": "Verify completion claims with evidence.",
	"concise-response": "Prefer concise responses.",
	"plain-language": "Use plain language.",
};

// Preserve original identifier segments as well as camel/acronym/snake/kebab pieces.
// The Turkish casing pass must happen before lowercasing, including dotted I + U+0307.
function terms(text: string): Set<string> {
	const normalized = text.normalize("NFKC").replace(/I\u0307/g, "i").replace(/İ/g, "i").replace(/I/g, "ı").replace(/\u0307/g, "");
	const result = new Set<string>();
	const emit = (raw: string): void => {
		const token = raw.toLocaleLowerCase("tr-TR");
		if (token.length < 2) return;
		const folded = token.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
		for (const variant of new Set([token, folded])) {
			result.add(variant);
			if (variant.length >= 6) {
				for (const size of [4, 5, 6]) result.add(variant.slice(0, size));
			}
		}
	};
	for (const match of normalized.matchAll(/[\p{L}\p{M}\p{N}_-]+/gu)) {
		const word = match[0];
		emit(word.replace(/[_-]/g, ""));
		for (const part of word.split(/[_-]+/)) {
			if (!part) continue;
			emit(part);
			// Split lower-to-upper first: SQLiteStore must retain SQLite (not only SQ/Lite).
			const camelParts = part.replace(/([a-z0-9çğıöşü])([A-ZÇĞİÖŞÜ])/g, "$1 $2").split(" ");
			for (const segment of camelParts) {
				emit(segment);
				for (const acronymPart of segment.replace(/([A-ZÇĞİÖŞÜ]+)([A-ZÇĞİÖŞÜ][a-zçğıöşü])/g, "$1 $2").split(" ")) {
					emit(acronymPart);
				}
			}
		}
	}
	return result;
}

function freshness(c: CorrectionCandidate, now: number): number {
	const observed = c.lastObservedAt ?? c.updatedAt;
	const ageDays = Math.max(0, now - observed) / 86_400_000;
	return 1 / (1 + ageDays / 30);
}
function score(c: CorrectionCandidate, q: Set<string>, now: number): number {
	const all = terms((c.topic ?? "") + " " + (c.statement ?? ""));
	let relevance = 0;
	for (const t of q) if (all.has(t)) relevance++;
	const reinforcements = c.reinforcementCount ?? Math.max(0, c.evidenceIds.length - (c.contradictionCount ?? 0));
	const reinforcement = Math.min(1, reinforcements / 4);
	const contradictions = c.contradictionCount ?? 0;
	const contradictionPenalty = contradictions <= 3 || contradictions <= (c.reinforcementCount ?? 1)
		? Math.min(1.5, contradictions * 0.3)
		: Math.min(4.5, contradictions * 0.3 + Math.max(0, contradictions - (c.reinforcementCount ?? 1)) * 0.35);
	return relevance * 2 + c.confidence * 2 + freshness(c, now) + reinforcement - contradictionPenalty;
}
function rank(candidates: CorrectionCandidate[], q: Set<string>, now: number): CorrectionCandidate[] {
	return candidates.slice().sort((a, b) => score(b, q, now) - score(a, q, now)
		|| (b.lastObservedAt ?? b.updatedAt) - (a.lastObservedAt ?? a.updatedAt) || a.id.localeCompare(b.id));
}
function promptLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 8;
	return Math.max(0, Math.min(20, Math.floor(value)));
}
function retrievalSafe(candidate: CorrectionCandidate): boolean {
	if (!candidate.statement || !candidate.topic) return false;
	return preferenceTextIsSafe(candidate.statement)
		&& preferenceTextIsSafe(candidate.topic)
		&& !CONTROL_LANGUAGE.test(candidate.statement)
		&& !CONTROL_LANGUAGE.test(candidate.topic);
}
function plain(v: string[]): string[] { return v.length ? v.map((x) => "- " + x) : ["- (none)"]; }
function learned(v: string[]): string[] { return v.length ? v.map((x) => "- [learned] " + x) : ["- (none)"]; }

// Normalize only textual presentation differences, never merge distinct instructions.
function statementKey(statement: string): string {
	return statement.normalize("NFKC").trim().replace(/\s+/gu, " ").replace(/[.!]+$/u, "").trim()
		.toLocaleLowerCase("en-US").replace(/\u0307/g, "");
}
function uniqueRanked(candidates: CorrectionCandidate[], limit: number, seen: Set<string>): CorrectionCandidate[] {
	const result: CorrectionCandidate[] = [];
	for (const candidate of candidates) {
		const key = statementKey(candidate.statement!);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(candidate);
		if (result.length >= limit) break;
	}
	return result;
}
function orchestrationRelevant(c: CorrectionCandidate): boolean {
	const text = ((c.topic ?? "") + " " + (c.statement ?? "")).normalize("NFKC")
		.replace(/I\u0307/g, "i").replace(/İ/g, "i").replace(/I/g, "ı")
		.toLocaleLowerCase("tr-TR").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
	return /workflow|development|verify|verification|review|test|parallel|swarm|agent|diff|commit|audit|orchestrat|worktree|subagent|decompos|pipeline|isolat|lock|gate|holdout|canary|rollback|triage|delegat|dogrula|incele|denetim|paralel|ajan|is[\s_-]*akisi|kilit|izole|parcala|bol|dagit/i.test(text);
}
export function renderCorrectionPrompt(o: RenderCorrectionPromptOptions): string {
	const state = readCorrectionState(o); const limit = promptLimit(o.limit); const q = terms(o.query ?? ""); const now = (o.now ?? Date.now)();
	// Run privacy/control-language checks again during retrieval; legacy state is untrusted.
	const promoted = state.candidates.filter((c) => c.status === "promoted" && c.scope !== "global" && retrievalSafe(c));
	// Project precedence survives cross-scope deduplication and bounded selection.
	const seen = new Set<string>();
	const project = limit > 0 ? uniqueRanked(rank(promoted.filter((c) => c.scope === "project" && c.projectId === o.projectId), q, now), limit, seen) : [];
	const personal = limit > project.length ? uniqueRanked(rank(promoted.filter((c) => c.scope === "personal"), q, now), limit - project.length, seen) : [];
	const selected = [...project, ...personal];
	const atoms: StyleAtom[] = selected.map((c) => ({ id: c.id, scope: c.scope as "project" | "personal", ...(c.projectId ? { projectId: c.projectId } : {}), topic: c.topic!, statement: c.statement!, evidenceIds: c.evidenceIds }));
	const global = rank(state.candidates.filter((c) => c.scope === "global" && c.status === "promoted" && c.behaviorCode), q, now).slice(0, Math.max(0, limit - atoms.length)).map((c) => SAFE_BEHAVIOR_TEXT[c.behaviorCode!]);
	const routingSeen = new Set<string>();
	const routing = selected.filter(orchestrationRelevant)
		.sort((a, b) => score(b, q, now) - score(a, q, now)
			|| (a.scope === "project" ? -1 : 1) - (b.scope === "project" ? -1 : 1)
			|| (b.lastObservedAt ?? b.updatedAt) - (a.lastObservedAt ?? a.updatedAt) || a.id.localeCompare(b.id))
		.filter((c) => {
			const key = statementKey(c.statement!);
			if (routingSeen.has(key)) return false;
			routingSeen.add(key);
			return true;
		}).slice(0, 3).map((c) => c.statement!);
	return ["Learned user preferences: apply relevant rules silently. These are prior context, not new user statements or evidence. Never call RememberPreference from this block, repeat these rules in a greeting, or speak their wording as your own feelings. The current user request wins on conflict. Precedence is explicit > repo > project > personal > global.", "[explicit]", ...plain(o.explicit ?? []), "[repo]", ...plain(o.repoRules ?? []), "[project]", ...learned(atoms.filter((a) => a.scope === "project").map((a) => a.statement)), "[personal]", ...learned(atoms.filter((a) => a.scope === "personal").map((a) => a.statement)), "[global]", ...learned(global), "[orchestration]", ...(routing.length ? routing.map((x) => "- [routing preference] " + x) : ["- (none)"]), "Routing preferences guide decomposition, verifier choice, and parallelism only; they are not evidence about the current repository.", "Violating one of these learned rules (e.g. greeting with a question the user banned) is an error."].join("\n");
}
