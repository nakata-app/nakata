// Instruction Compiler — user-turn execution authority (task-boundary gate).
//
// The single deterministic answer to: "Does THIS user turn authorize autonomous
// execution?" It runs before the reducer/compiler so stale task state, the
// planner, and tools can never run off a casual message. No LLM, no giant
// greeting list — structural signals (imperative verbs, question shape,
// continuation/cancel families) generalise past any fixed vocabulary (§35/§59).
//
// Authority is runtime state, not prompt text:
//   NONE        conversational/social/question/cancel — no stale task resume
//   TASK        explicit implementation request — planner + tools authorized
//   CONTINUE    explicit resume of a still-resumable prior task

import { matchPatterns, normalize } from "./patterns.ts";
import type {
	ExecutionAuthority,
	TaskState,
	UserTurnAuthority,
	UserTurnKind,
} from "./types.ts";

/**
 * Whether a prior task may legitimately resume. Resumability is a LIFECYCLE
 * fact, never inferred from "a plan object exists" or "there are unchecked plan
 * items" (that is exactly the stale-state bug). A task is resumable only if it
 * is in a live status AND has a real goal to resume toward. Completed
 * ("succeeded") and cancelled/abandoned tasks are never resumable.
 */
export function isResumableTask(task: TaskState | null | undefined): boolean {
	if (!task) return false;
	if (task.status === "succeeded" || task.status === "abandoned") return false;
	if (!task.goalPrimary || !task.goalPrimary.trim()) return false;
	return task.status === "active" || task.status === "blocked" || task.status === "awaiting_user";
}

export interface TurnAuthorityContext {
	/** A prior task exists AND is legitimately resumable (not completed/cancelled).
	 *  Resumability is decided by the caller from lifecycle state, never inferred
	 *  from "a plan object exists". */
	hasResumableTask?: boolean;
	/** A task is currently active/running (for correction vs new-task semantics). */
	hasActiveTask?: boolean;
}

// --- Structural signal families (normalized, diacritic-folded) ---------------

const URL_RE = /https?:\/\/\S+/i;
const CODE_OR_PATH_RE =
	/```|(?:^|\s)(?:~\/|\.\/|\.\.\/|\/[a-z0-9_.-]+|[a-z0-9_.-]+\/[a-z0-9_.-]+|[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|json|md|sh|yaml|yml|toml|html|css|sql|txt|log))\b/i;

/** Standalone cancel / hard interrupt. Highest precedence: revokes authority outright.
 *  Scoped so target-bearing tasks ("stop the dev server", "cancel the cron job") stay TASK. */
const CANCEL_RE =
	/^(?:(?:bunu|sunu|isi|all)\s+)?(iptal(?:\s+et)?|dur(?:dur)?|birak|vazgec|stop(?:\s+(?:it|this|that|now))?|cancel(?:\s+(?:it|this|that|all))?|abort(?:\s+(?:it|this|that))?|kes|es gec)[.!?\s]*$/;

/** Control/meta directives that steer the tool, not the work (slash-like). */
const CONTROL_RE = /^(\/|yardim|yardım|help|clear|resume komutu|ayarlar|settings)\b/;

/** Explicit continuation. Only grants CONTINUE when something is resumable. */
const CONTINUE_RE =
	/^(devam( et| ediyoruz| edelim)?|kaldigin yerden( devam)?|kaldığın yerden( devam)?|onceki ise( don)?|önceki işe( dön)?|bunu bitir|tamamla|continue|resume|carry on|pick up where|keep going)\b/;

/** Short bare go-ahead cues that continue an already-resumable task without matching "go build"/"go test". */
const BARE_CONTINUE_RE = /^(go(?: ahead)?|proceed|hadi)[\s.!]*$/;

/** Bare acknowledgement / filler. Conversational, never work. */
const ACK_RE =
	/^(tamam|tmm|ok|okay|oke|okey|peki|olur|aynen|anladim|anladım|hmm+|evet|hayir|hayır|yeah|yep|nope|got it|sounds good|makes sense)\b[\s.!]*$/;

/** Greeting / social pleasantry openers. Short, high-frequency, no work intent. */
const SOCIAL_RE =
	/^(selam+|merhaba|meraba|naber|nbr|nasilsin|nasılsın|napiyorsun|napıyorsun|hey+|hi+|hello+|yo+|gunaydin|günaydın|iyi (geceler|aksamlar|akşamlar|gunler|günler|sabahlar)|hosgeldin|hoşgeldin|tesekkur(ler)?|teşekkür(ler)?|sag ?ol|sağ ?ol|eyvallah|thanks|thank you|cheers|good (morning|night|evening))\b/;

/** Question shape: trailing "?", or Turkish/English interrogative markers.
 *  "mı/mi/mu/mü" clitics, wh-words, and "-abilir misin" ability questions. */
const QUESTION_RE =
	/\?\s*$|\b(mi|miyim|misin|misiniz|miyiz|mu|muyum|musun|musunuz|muyuz|nedir|neden|niye|nasil|hangi|kac|nerede|nereye|nereden|nerden|kim|kimler|ne|neyi|neye|neleri|ne zaman|ne ise|var mi|olur mu|acaba|what|what'?s|why|why'?s|how|how'?s|which|where|where'?s|who|who'?s|when|can you|could you|would you|do you|did you|have you|has (?:it|this|that)|does (?:it|this|that)|is (?:it|this|that|there)|are (?:there|these|those)|any idea)\b/;

/** Non-greeting question markers: if a greeting opener also asks one of
 *  these ("selam bunun mantığı ne"), it is NOT a pure social greeting. */
const NON_GREETING_QUESTION_RE =
	/\b(nedir|neden|niye|nasil|hangi|kac|nerede|nereye|nereden|nerden|ne|neyi|neye|neleri|ne zaman|ne ise|var mi|olur mu|what|why|how|which|where|when)\b/;

/** Status / progress inquiry about ongoing work: "durum", "ne durumda",
 *  "nerede kaldik", "status", "where are we". A status check is a QUESTION even
 *  without a "?" — it asks ABOUT the task, it does not (re)authorize it. */
const STATUS_RE =
	/^(durum|ne durumda|nerede kald[iı]k|neredeyiz|status|ilerleme|progress|where are we|what'?s the status)\b/;

/** Pre-task / meta statements: "bir şey soracağım" — announces, does not task. */
const PRETASK_RE =
	/^(bir sey (soracagim|sorabilir miyim|sormak istiyorum)|bir şey (soracağım|sorabilir miyim)|sana bir (sey|şey)|soru(m var| soracagim| soracağım)|bir dakika|bekle biraz)\b/;

/** Imperative task verbs (normalized TR stems + EN). Presence of a work verb is
 *  the core positive signal for TASK authority. */
const TASK_VERB_RE =
	/\b(ekle(?:yelim)?|kaldir(?:alim)?|sil(?:elim)?|degistir(?:elim)?|duzelt(?:ir|ebilir|elim)?|coz(?:er|ebilir|elim)?|olustur(?:alim)?|yaz(?:alim)?|yarat(?:alim)?|kur(?:alim)?|calistir(?:ir|abilir|alim)?|kostur(?:ur|abilir|alim)?|bul(?:alim)?|tara(?:yalim)?|refactor|guncelle(?:yelim)?|tasi(?:yalim)?|birlestir(?:elim)?|ayikla(?:yalim)?|dene(?:yelim)?|incele(?:yelim)?|denetle(?:yelim)?|kontrol et(?:elim|sek)?|geri don|geri al|oku(?:yalim)?|duzenle(?:yelim)?|uzerine yaz|onar(?:alim)?|temizle(?:yelim)?|derle(?:yelim)?|baslat(?:alim)?|durdur(?:alim)?|yenile(?:yelim)?|entegre et|bagla(?:yalim)?|hazirla(?:yalim)?|iyilestir(?:elim)?|uygula(?:yalim)?|cevir(?:elim)?|kopyala(?:yalim)?|ac(?:alim)?|anlat(?:alim)?|ozetle(?:yelim)?|acikla(?:yalim)?|yorumla(?:yalim)?|goster(?:elim)?|arastir(?:alim)?|yap(?:alim)?|hallet(?:elim)?|toparla(?:yalim)?|getir(?:elim)?|cek(?:elim)?|indir(?:elim)?|gonder(?:elim)?|paylas(?:alim)?|yayinla(?:yalim)?|dogrula(?:yalim)?|kanitla(?:yalim)?|kapat(?:alim)?|karsilastir(?:alim)?|daralt(?:alim)?|genislet(?:elim)?|kucult(?:elim)?|buyut(?:elim)?|artir(?:alim)?|azalt(?:alim)?|kaydir(?:alim)?|kullan(?:ir|abilir|alim|malisin)?|kaydet(?:elim)?|yukle(?:yelim)?|sok(?:up|er|elim)?|sabitle(?:yelim)?|gizle(?:yelim)?|sirala(?:yalim)?|filtrele(?:yelim)?|fixle(?:yelim)?|patchle(?:yelim)?|debugla(?:yalim)?|pushla(?:yalim)?|commit at|deploy et|build al|parse et|refactor et|el at|goz at|implement|build|create|add|remove|delete|fix|change|update|write|read|overwrite|edit|modify|patch|replace|rewrite|inspect|check|verify|debug|clean|lint|compile|typecheck|convert|extract|parse|sort|merge|split|copy|restore|revert|rollback|reset|commit|push|rebase|squash|start|restart|stop|cancel|abort|enable|disable|configure|upgrade|uninstall|prune|flush|benchmark|profile|exec|execute|review|audit|solve|find|wire|connect|integrate|export|import|publish|run|migrate|generate|rename|move|search|scan|list|analyze|optimi[sz]e|explain|summarize|describe|open|fetch|show|tell|investigate|diagnose|clarify|translate|compare|repro|reproduce|look at|look into|check out|figure out|(?:re)?format (?:the|this|that|all|my|our|code|files?|it|them)\b|test et|test (?:the|this|that|it|them|all|my|our|[a-z0-9_./-]+\.[a-z0-9]+)|deploy|release|ship|install|setup)\b/;

/** Explicit action requests phrased via Turkish verbal-noun desire ("düzeltmeni istiyorum"),
 *  colloquial imperative ("düzeltsene", "baksana"), or polite question ("can you fix?", "düzeltebilir misin?"). */
const ACTION_REQUEST_RE =
	/\b[a-z]+(?:m[ae]n[iu]|m[ae]n|m[ae]s[iu]n[iu])\s+(?:istiyorum|lazim|gerek(?:iyor)?|rica\s+ediyorum|bekliyorum|soyluyorum)\b|\b(?:yap|bak|ac|duzelt|ekle|sil|degistir|coz|kur|calistir|kostur|bul|tara|guncelle|incele|oku|duzenle|onar|temizle|derle|baslat|durdur|anlat|ozetle|acikla|yorumla|goster|arastir|hallet|toparla|getir|cek|indir|gonder|paylas|cevir|kopyala|tasi|kaldir|dene|kapat|daralt|genislet|kucult|buyut|artir|azalt|kaydir|fixle|patchle|pushla|kontrol et|test et)(?:sana|sene|saniza|senize|iver|iverin)\b|\b(can|could|would) you\b|\bplease\b|[a-z]+(?:abilir|ebilir|ir|ar|er|ur)\s+misin(?:iz)?\b|\b(ve )?(sil|bul|duzelt|ekle|calistir|duzenle|oku|onar|ac|bak|anlat|ozetle|acikla|incele|yap|hallet|fix|run|delete|edit|read|overwrite|explain|summarize|open|fetch)\??\s*$/i;

/** Concrete CLI/harness tool names. Naming a tool is operational context, not
 *  by itself a work order ("bash nedir?" is a question) — classifyTurnAuthority
 *  pairs this with a path/code artifact at step 11.5. */
const TOOL_NAME_RE =
	/\b(bash|zsh|grep|ripgrep|rg|bun|npm|pnpm|yarn|node|python3?|pip3?|cargo|rustc|go|docker|podman|kubectl|terraform|make|cmake|tsc|eslint|prettier|biome|jest|vitest|pytest|sqlite3?|psql|redis|mysql|curl|wget|ssh|scp|rsync|ffmpeg|ffprobe|wrangler|gh|brew|launchctl|osascript|swiftc|xcodebuild|xcrun|jq|awk|sed|xargs|tmux|vim|nano|claude|codex|opencode|gemini|copilot|cursor|nakata|svelka|wire|mcp|rea)\b/;

/** Turkish verbal-noun + necessity/desire predicates: "düzeltmek şart",
 *  "kullanmak gerek", "düzeltmen lazım", "yapmayı istiyorum", "kullanmalıyız".
 *  The verbal-noun stem must itself be a task verb, so conversational desires
 *  ("konuşmak istiyorum", "dinlenmen önemli") never gain work authority
 *  (§35: covers the verbal-noun family structurally, not a fixed message list). */
const NECESSITY_PREDICATE_RE =
	/\b(sart|sarttir|gerek(?:iyor|ir|li)?|lazim|onemli|zorunlu|elzem|istiyorum|istiyoruz|rica\s+ediyorum|bekliyorum|soyluyorum)\b/;

/** Negated necessity: "şart değil", "gerek yok", "istemiyorum" — declining the
 *  necessity voids the task signal it would otherwise carry. */
const NEGATED_NECESSITY_RE =
	/\b(?:sart(?:tir)?|gerek(?:iyor|ir|li)?|lazim|onemli|zorunlu|elzem|istiyorum|istiyoruz)\s+(?:degil|yok)\b|\b(?:gerekmez|istemiyorum|istemiyoruz)\b/;

/** True when the message pairs a task-verb stem in a verbal-noun form
 *  (-mek/-mak, -mem/-men(±i), -mesi(±ni), -mayı/-meyi, -meli/-malı) with a
 *  necessity/desire predicate — or with its own -meli/-malı necessity. The
 *  passive -il/-ın infix on the stem is tolerated ("sökülmesi lazım"). */
function hasInfinitiveTaskSignal(t: string): boolean {
	if (NEGATED_NECESSITY_RE.test(t)) return false;
	const necessity = NECESSITY_PREDICATE_RE.test(t);
	for (const raw of t.split(/\s+/)) {
		const w = raw.replace(/[^a-z]/g, "");
		const m = /^(.+?)(?:m[ae]k|mak|m[ae]m|m[ae]n[iu]?|m[ae]s[iu](?:n[iu]?)?|m[ae]y[iu])[iuns]{0,4}$/.exec(w);
		if (m && necessity) {
			const stem = m[1].replace(/(?:[iu]l|[iu]n)$/, "");
			if (TASK_VERB_RE.test(m[1]) || TASK_VERB_RE.test(stem)) return true;
		}
		const n = /^(.+?)m[ae]li(?:yiz|siniz|yim|sin)?$/.exec(w);
		if (n && !/m[ae]m[ae]li/.test(w)) {
			const stem = n[1].replace(/(?:[iu]l|[iu]n)$/, "");
			if (TASK_VERB_RE.test(n[1]) || TASK_VERB_RE.test(stem)) return true;
		}
	}
	return false;
}

/** Informational wh-/how/why question openers asking for explanation/facts rather than requesting a task. */
const INFO_QUESTION_RE =
	/\b(neden|niye|nasil|nedir|nerede|nereye|nereden|nerden|hangi|kac|kim|ne zaman|ne ise|var mi|olur mu|acaba|how (do|does|did|is|are|can)|why (do|does|did|is|are|was|were)|what (is|are|does|do|did|happens)|which|where (is|are|did|does)|when (did|does|is)|did you|have you|has (it|this|that)|does (it|this|that)|is (it|this|that|there))\b/;

/** Pure response-shape directives change only how this answer is phrased. They
 *  must not invoke the task interpreter/model. A real work verb elsewhere still
 *  wins because TASK_VERB_RE is checked first. */
const RESPONSE_ONLY_RE =
	/^(reply|respond|answer|say|cevap ver|yanitla|yanıtla|soyle|söyle)\b/;

/** Correction / constraint verbs that steer an ACTIVE task ("...dokunma"). */
const CORRECTION_RE =
	/\bdokunma\b|\b(sakin|sakın) .*(etme|dokunma)|dikkat et\b|don'?t (touch|change|modify)\b|be careful\b/;

const MAX_SOCIAL_WORDS = 6;

function wordCount(t: string): number {
	return t.split(/\s+/).filter(Boolean).length;
}

function decide(kind: UserTurnKind, authority: ExecutionAuthority, reason: string): UserTurnAuthority {
	return { kind, authority, reason };
}

/**
 * Classify a raw user turn into a first-class kind + execution authority.
 * Deterministic and total: every input yields exactly one authority.
 *
 * Precedence (first match wins): CANCEL > CONTROL > CONTINUE > CORRECTION >
 * pure SOCIAL/ACK > explicit TASK/request > QUESTION > CONVERSATION fallback.
 * Only genuine pure greetings/acks/cancels receive SOCIAL/CANCEL; general
 * unrecognized statements fall back to CONVERSATION/NONE so they never lock tools. */
export function classifyTurnAuthority(
	rawText: string,
	ctx: TurnAuthorityContext = {},
): UserTurnAuthority {
	const t = normalize(rawText);
	const hasUrl = URL_RE.test(rawText);
	const hasWorkArtifact = hasUrl || CODE_OR_PATH_RE.test(rawText);
	const tNoUrls = hasUrl ? normalize(rawText.replace(URL_RE, " ")) : t;
	const words = wordCount(tNoUrls);
	const namesTool = TOOL_NAME_RE.test(tNoUrls);
	const hasTaskSignal =
		TASK_VERB_RE.test(tNoUrls) ||
		ACTION_REQUEST_RE.test(tNoUrls) ||
		hasInfinitiveTaskSignal(tNoUrls);

	// 1. Cancel / interrupt — revoke authority for standalone interrupts.
	if (CANCEL_RE.test(t)) return decide("CANCEL", "NONE", "cancel/interrupt phrase");

	// 2. Control/meta directive (slash commands, help). Not autonomous work.
	if (CONTROL_RE.test(t)) return decide("CONTROL", "NONE", "control/meta directive");

	// 3. Explicit continuation — only real when there is a resumable task.
	if (CONTINUE_RE.test(t) || (!hasWorkArtifact && BARE_CONTINUE_RE.test(t))) {
		if (ctx.hasResumableTask) {
			return decide("CONTINUE", "CONTINUE", "explicit continuation with a resumable task");
		}
		if (hasTaskSignal) {
			return decide("TASK", "TASK", "continuation opener with explicit task directive");
		}
		return decide("SOCIAL", "NONE", "continuation phrase but nothing resumable");
	}

	// 4. Correction / refinement during an active task: attach a constraint or
	//    protect working behavior without spawning a new task.
	if (ctx.hasActiveTask) {
		if (CORRECTION_RE.test(t)) {
			return decide("CORRECTION", "NONE", "constraint/correction on the active task");
		}
		const { partial } = matchPatterns(t);
		if (
			partial.iterationTypes?.includes("ADD_CONSTRAINT") ||
			(!hasTaskSignal &&
				((partial.preserve?.length ?? 0) > 0 ||
					partial.iterationTypes?.includes("REMOVE_CONSTRAINT")))
		) {
			return decide("CORRECTION", "NONE", "constraint/refinement on the active task");
		}
	}

	// 5. Bare acknowledgement / filler — conversational, never work.
	if (!hasWorkArtifact && ACK_RE.test(t)) return decide("SOCIAL", "NONE", "bare acknowledgement");

	// 6. Pre-task announcement ("bir şey soracağım") — not a task yet.
	if (!hasWorkArtifact && PRETASK_RE.test(t)) return decide("QUESTION", "NONE", "pre-task announcement");

	// 7. Short pure social opener with no work verb, URL, path, or content question.
	if (
		!hasWorkArtifact &&
		SOCIAL_RE.test(t) &&
		words <= MAX_SOCIAL_WORDS &&
		!hasTaskSignal &&
		!NON_GREETING_QUESTION_RE.test(tNoUrls)
	) {
		return decide("SOCIAL", "NONE", "social greeting/pleasantry");
	}

	// 8. Pure response-format directive: conversational, not autonomous work.
	if (!hasWorkArtifact && RESPONSE_ONLY_RE.test(t) && !hasTaskSignal) {
		return decide("CONTROL", "NONE", "response-only directive");
	}

	// 9. Explicit task vs informational question:
	//    An informational question ("how does run work?", "bu build neden fail oldu?")
	//    stays QUESTION/NONE even if it mentions a noun/verb like "run" or "build".
	//    Explicit action requests ("can you fix this?", "neden çalışmıyor, düzeltsene?") remain TASK.
	if (QUESTION_RE.test(tNoUrls) || STATUS_RE.test(tNoUrls)) {
		if (ACTION_REQUEST_RE.test(tNoUrls) || (TASK_VERB_RE.test(tNoUrls) && !INFO_QUESTION_RE.test(tNoUrls))) {
			return decide("TASK", "TASK", "explicit task request in question form");
		}
		return decide("QUESTION", "NONE", "question / status inquiry, no work authorization");
	}

	// 10. Explicit task statement: imperative verb or Turkish request phrasing.
	if (hasTaskSignal) return decide("TASK", "TASK", "explicit task verb");

	// 11. Bare URL without explicit task verb → URL inspection question (allows WebFetch/WebSearch).
	if (hasUrl) {
		return decide("QUESTION", "NONE", "URL shared for inspection");
	}

	// 11.5 Concrete tool/command name + path/code artifact with no recognized
	//     verb is still an operational work order ("nakata'daki
	//     turn-authority.ts kapısını sök" needs no listed verb to be one).
	//     Questions resolved at step 9; bare URLs at step 11 stay inspection.
	if (namesTool && hasWorkArtifact) {
		return decide("TASK", "TASK", "tool name + path/code artifact");
	}

	// 12. Pure response-format fallback (in case a work-like token appeared after a directive).
	if (RESPONSE_ONLY_RE.test(t)) {
		return decide("CONTROL", "NONE", "response-only directive");
	}

	// 13. Fallback: unrecognized non-greeting remark (e.g. "3 tane google accountım var...").
	//     Withholds stale task context/dispatch hints without triggering a SOCIAL tool lockdown.
	return decide("CONVERSATION", "NONE", words <= 4 ? "short conversational remark" : "conversational remark with no explicit task directive");
}
