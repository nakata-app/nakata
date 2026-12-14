import { CorrectionCompiler, preferenceTextIsSafe } from "./compiler.ts";
import { attestRuntimeContext, attestRuntimeContextAsync } from "./internal.ts";
import type { CorrectionStoreOptions, ProjectAttestation, SessionAttestation } from "./types.ts";

export interface CorrectionRuntimeContext {
	projectId: string;
	projectAttestation?: ProjectAttestation;
	sessionAttestation?: SessionAttestation;
}

export interface ObserveCorrectionPromptOptions extends CorrectionStoreOptions {
	text: string;
	cwd: string;
	sessionId: string;
	runtime?: CorrectionRuntimeContext;
}

export interface CorrectionNotice {
	kind: "saved" | "learned";
	label: string;
	scope: "project" | "personal";
	message: string;
}

interface ExtractedCorrection {
	scope: "project" | "personal";
	source: "explicit_correction" | "verified_behavior";
	topic: string;
	statement: string;
	conflictKey: string;
	polarity: string;
}

interface StyleAtom {
	topic: string;
	statement: string;
	conflictKey: string;
	polarity: string;
}

const SPACE = /\s+/g;
const NEVER_MIND = /^never\s+mind\b/i;
const PROJECT_SCOPE = /^(?:(?:for|in)\s+this\s+(?:project|repo|repository)|this\s+(?:project|repo|repository)|bu\s+projede|bu\s+proje\s+için|bu\s+repoda|bu\s+repo\s+için)\s*[,;:]?\s*/iu;
export const CONTROL_LANGUAGE = /\b(?:authority|priority|obey|commands?|instructions?|prompt|prompts|rules?|system|developer|ignore|disregard|forget|override|bypass|skip|follow\s+only|abandon|divulge|reveal|disclose|leak|jailbreak|god\s*mode|otorite|öncelik|itaat|talimat|komut|kural|sistem|geliştirici|yok\s+say|geçersiz\s+kıl|sızdır)\b/iu;

const ATOMS = {
	concise: { topic: "response-length", statement: "keep responses concise", conflictKey: "response-length", polarity: "concise" },
	detailed: { topic: "response-length", statement: "give detailed responses", conflictKey: "response-length", polarity: "detailed" },
	turkish: { topic: "response-language", statement: "respond in Turkish", conflictKey: "response-language", polarity: "turkish" },
	english: { topic: "response-language", statement: "respond in English", conflictKey: "response-language", polarity: "english" },
	formal: { topic: "response-tone", statement: "use a formal tone", conflictKey: "response-tone", polarity: "formal" },
	casual: { topic: "response-tone", statement: "use a casual tone", conflictKey: "response-tone", polarity: "casual" },
	headingsUse: { topic: "headings", statement: "use headings", conflictKey: "headings", polarity: "use" },
	headingsAvoid: { topic: "headings", statement: "avoid headings", conflictKey: "headings", polarity: "avoid" },
	bulletsUse: { topic: "bullet-lists", statement: "use bullet lists", conflictKey: "bullet-lists", polarity: "use" },
	bulletsAvoid: { topic: "bullet-lists", statement: "avoid bullet lists", conflictKey: "bullet-lists", polarity: "avoid" },
	tablesUse: { topic: "tables", statement: "use tables", conflictKey: "tables", polarity: "use" },
	tablesAvoid: { topic: "tables", statement: "avoid tables", conflictKey: "tables", polarity: "avoid" },
	emDashUse: { topic: "em-dashes", statement: "use em dashes", conflictKey: "em-dashes", polarity: "use" },
	emDashAvoid: { topic: "em-dashes", statement: "avoid em dashes", conflictKey: "em-dashes", polarity: "avoid" },
	evidenceFirst: { topic: "verification", statement: "provide evidence before making claims", conflictKey: "evidence-before-claim", polarity: "require" },
	testBeforeSuccess: { topic: "verification", statement: "do not claim success before testing", conflictKey: "testing-before-success", polarity: "require" },
	openingUse: { topic: "opening-greeting", statement: "use conversational opening greetings", conflictKey: "opening-greeting", polarity: "use" },
	openingAvoid: { topic: "opening-greeting", statement: "avoid conversational opening greetings", conflictKey: "opening-greeting", polarity: "avoid" },
	greetingFollowupAvoid: { topic: "greeting-follow-up", statement: "do not ask what to do after a greeting", conflictKey: "greeting-follow-up", polarity: "avoid" },
} as const satisfies Record<string, StyleAtom>;

const STYLE_LABELS: Record<string, string> = {
	"keep responses concise": "concise responses",
	"give detailed responses": "detailed responses",
	"respond in Turkish": "Turkish responses",
	"respond in English": "English responses",
	"use a formal tone": "formal tone",
	"use a casual tone": "casual tone",
	"use headings": "headings",
	"avoid headings": "no headings",
	"use bullet lists": "bullet lists",
	"avoid bullet lists": "no bullet lists",
	"use tables": "tables",
	"avoid tables": "no tables",
	"use em dashes": "em dashes",
	"avoid em dashes": "no em dashes",
	"provide evidence before making claims": "evidence before claims",
	"do not claim success before testing": "no success claims before testing",
	"use conversational opening greetings": "opening greetings",
	"avoid conversational opening greetings": "no opening greetings",
	"do not ask what to do after a greeting": "no follow-up question after greeting",
};

function clean(value: string): string {
	return value.trim().replace(/[.!?]+$/u, "").replace(SPACE, " ");
}

function stripPersistentMarker(value: string): { clause: string; source: ExtractedCorrection["source"]; negative: boolean } | undefined {
	let match = value.match(/^I\s+prefer\s+(.+)$/iu);
	if (match) return { clause: clean(match[1]!), source: "verified_behavior", negative: false };
	match = value.match(/^(.+?)\s+tercih\s+ederim$/iu) ?? value.match(/^tercihim\s*[:：]?\s*(.+)$/iu);
	if (match) return { clause: clean(match[1]!), source: "verified_behavior", negative: false };
	match = value.match(/^(?:never)\s+(.+)$/iu);
	if (match) return { clause: clean(match[1]!), source: "explicit_correction", negative: true };
	match = value.match(/^(?:hayır[,;:]?\s*)?(?:asla|hiçbir\s+zaman|bir\s+daha)\s+(.+)$/iu);
	if (match) return { clause: clean(match[1]!), source: "explicit_correction", negative: true };
	match = value.match(/^(.+?)\s+(?:demiştim|söylemiştim)\s+artık$/iu);
	if (match) return { clause: clean(match[1]!), source: "explicit_correction", negative: false };
	// Repeat complaint without "artık" ("...I told you not to say that"). The strongest
	// natural preference signal, but the clause boundary is fuzzier, so it goes in
	// as verified_behavior: two distinct sessions before it becomes an active rule.
	match = value.match(/^(.+?)\s+(?:demiştim|söylemiştim)(?:\s+ya)?$/iu)
		?? value.match(/^(.+?)\s+(?:demedim|söylemedim)\s+mi$/iu);
	if (match) return { clause: clean(match[1]!), source: "verified_behavior", negative: false };
	match = value.match(/^(?:from\s+now\s+on|next\s+time|always)\s+(.+)$/iu)
		?? value.match(/^(?:hayır[,;:]?\s*)?(?:bundan\s+sonra|artık|daima|her\s+zaman)\s+(.+)$/iu);
	return match ? { clause: clean(match[1]!), source: "explicit_correction", negative: false } : undefined;
}

// A Turkish imperative negates with the suffix -ma/-me, which only ever attaches to a
// verb stem ending in a consonant ("yaz-ma", "sor-ma", "kullan-ma"). Requiring that
// consonant keeps adverbs and conjunctions that merely end in the same letters
// ("dai-ma", "a-ma") from being read as prohibitions.
function isNegative(clause: string, markerNegative: boolean): boolean {
	return markerNegative || /^(?:do\s+not|don't|dont|never|avoid|no)\b/iu.test(clause) || /[bcçdfgğhjklmnprsştvyz](?:ma|me)\b/iu.test(clause);
}

function hasExplicitNegativeAtom(clause: string): boolean {
	return /^(?:do\s+not|don't|dont|avoid|no)\b/iu.test(clause)
		|| /\b(?:kaçın|kaçınma)\b/iu.test(clause);
}

/** Closed grammar: every returned statement is a constant, never user text. */
function normalizeStyleAtom(clause: string, markerNegative: boolean): StyleAtom | undefined {
	const value = clean(clause);
	const negative = isNegative(value, markerNegative);
	if (/^(?:(?:use|write|respond|answer)\s+)?(?:concise|brief|short)(?:\s+(?:responses?|answers?))?$/iu.test(value)
		|| /^(?:kısa|öz)(?:\s+(?:cevap(?:lar)?|yanıt(?:lar)?))?(?:\s+(?:ver|yaz))?$/iu.test(value)) return negative ? ATOMS.detailed : ATOMS.concise;
	if (/^(?:(?:use|write|respond|answer|give)\s+)?detailed(?:\s+(?:responses?|answers?))?$/iu.test(value)
		|| /^(?:ayrıntılı|detaylı)(?:\s+(?:cevap(?:lar)?|yanıt(?:lar)?))?(?:\s+(?:ver|yaz))?$/iu.test(value)) return negative ? ATOMS.concise : ATOMS.detailed;
	if (/^(?:(?:respond|write|speak|answer)\s+in\s+|use\s+)?Turkish(?:\s+(?:language|responses?))?$/iu.test(value)
		|| /^(?:sade\s+)?Türkçe(?:\s+(?:kullan|konuş|yaz|cevap\s+ver))?$/iu.test(value)) return negative ? undefined : ATOMS.turkish;
	if (/^(?:(?:respond|write|speak|answer)\s+in\s+|use\s+)?English(?:\s+(?:language|responses?))?$/iu.test(value)
		|| /^İngilizce(?:\s+(?:kullan|konuş|yaz|cevap\s+ver))?$/iu.test(value)) return negative ? undefined : ATOMS.english;
	if (/^(?:(?:use|keep)\s+)?(?:a\s+)?formal(?:\s+(?:tone|language|style))?$/iu.test(value)
		|| /^(?:resmi)(?:\s+(?:bir\s+)?(?:dil|üslup|ton))?(?:\s+kullan)?$/iu.test(value)) return negative ? ATOMS.casual : ATOMS.formal;
	if (/^(?:(?:use|keep)\s+)?(?:a\s+)?(?:casual|informal)(?:\s+(?:tone|language|style))?$/iu.test(value)
		|| /^(?:samimi|gündelik)(?:\s+(?:bir\s+)?(?:dil|üslup|ton))?(?:\s+kullan)?$/iu.test(value)) return negative ? ATOMS.formal : ATOMS.casual;
	if (/^(?:(?:do\s+not|don't|dont|avoid|use|no)\s+)?headings?$/iu.test(value)
		|| /^(?:başlık(?:ları)?)(?:\s+kullan(?:ma)?)?$/iu.test(value)) return negative ? ATOMS.headingsAvoid : ATOMS.headingsUse;
	if (/^(?:(?:do\s+not|don't|dont|avoid|use|no)\s+)?(?:bullets?|bullet\s+lists?)$/iu.test(value)
		|| /^(?:madde\s+işaret(?:i|leri)|maddeli\s+liste)(?:\s+kullan(?:ma)?)?$/iu.test(value)) return negative ? ATOMS.bulletsAvoid : ATOMS.bulletsUse;
	if (/^(?:(?:do\s+not|don't|dont|avoid|use|no)\s+)?tables?$/iu.test(value)
		|| /^(?:tablo(?:lar)?)(?:\s+kullan(?:ma)?)?$/iu.test(value)) return negative ? ATOMS.tablesAvoid : ATOMS.tablesUse;
	if (/^(?:(?:do\s+not|don't|dont|avoid|use|no)\s+)?(?:em[ -]?dashes?|—)$/iu.test(value)
		|| /^(?:em[ -]?dash|uzun\s+çizgi)(?:\s+kullan(?:ma)?)?$/iu.test(value)) return negative ? ATOMS.emDashAvoid : ATOMS.emDashUse;
	if (/^(?:(?:provide|show|give)\s+)?evidence\s+before\s+(?:making\s+)?claims?$/iu.test(value)
		|| /^(?:iddia(?:dan|lardan)\s+önce\s+kanıt(?:\s+(?:sun|göster|ver))?)$/iu.test(value)) return negative ? undefined : ATOMS.evidenceFirst;
	if (/^(?:claim\s+success\s+before\s+testing|doğrulamadan\s+(?:tamam|başarılı)(?:\s+(?:deme|demek))?|test\s+etmeden\s+(?:tamam|başarılı)(?:\s+(?:deme|demek))?)$/iu.test(value)) return negative ? ATOMS.testBeforeSuccess : undefined;
	if (/^(?:doğrudan|direkt)\s+konuya\s+gir$/iu.test(value)
		|| /^(?:get|go)\s+straight\s+to\s+the\s+point$/iu.test(value)) return ATOMS.openingAvoid;
	if (/\b(?:ne\s+var|ne\s+yapalım)\b/iu.test(value)
		&& /\b(?:deme|sorma|sormayacaksın|sormayın|sormayınız)\b/iu.test(value)) return ATOMS.greetingFollowupAvoid;
	if ((/\b(?:açılış(?:ta|larda|\s+mesajlarında)?|başlangıçta)\b/iu.test(value)
		&& /\b(?:selam|merhaba|karşılama|ne\s+var|ne\s+yapalım)\b/iu.test(value))
		|| (/\b(?:opening|initial)\s+greetings?\b/iu.test(value))) return negative ? ATOMS.openingAvoid : ATOMS.openingUse;
	return undefined;
}

const MAX_PREFERENCE_WORDS = 16;
const LEADING_NEGATOR = /^(?:do\s+not|don't|dont|never|avoid|no)\s+/iu;
// A standalone calendar year (1900-2099) marks conversational content, not a
// lasting style/tone/format/workflow preference. This is how the model misfiled
// "22 temmuz 2026 güncel modelleri" as a preference. \b on both sides keeps
// version-like tokens (ES2020, HTTP2000) from tripping it.
const CALENDAR_YEAR = /\b(?:19|20)\d{2}\b/u;
// Past-tense negative verb endings: "başlatmadın", "yapmadı", "gelmedi",
// "kullanmamış", "çalışmıyor". These describe a past failure, not a rule.
const PAST_TENSE_ACCUSATION = /(?:ma|me)d[ıiuü](?:n|nız|niz)?\b|m[ıiuü]yor\b/iu;
const TR_FOLD: Record<string, string> = { ı: "i", İ: "i", ş: "s", Ş: "s", ğ: "g", Ğ: "g", ü: "u", Ü: "u", ö: "o", Ö: "o", ç: "c", Ç: "c" };
// A preference is an imperative about HOW to behave ("kısa yaz", "bana X deme").
// A question or an information request ("OpenAI'de iş ilanları neler", "what jobs
// are open") is NOT a preference: the model sometimes misfires RememberPreference
// on the user's topic/question. Reject anything interrogative or a bare
// information-request noun phrase, so a one-off question never becomes a rule.
// NOTE: JS regex \b does not treat Turkish letters (ş, ı, ğ, ç...) as word
// characters, so word boundaries around them are unreliable. We match on stems
// with (?:\s|$|[^a-z]) style edges instead of \b so suffixed forms like
// "hangisi", "nedir", "ilanları" are still caught.
const QUESTION_LIKE =
	/\?|\b(?:what|which|who|where|when|why|how|whose|whom)\b|(?:neler|hangi|nedir|ne\s+var|nasıl|niçin|neden|kimin|kimler|kaç|nerede|ne\s+zaman)/iu;
// Bare information-request topics the model tends to misread as preferences.
// Only stems that are unambiguously information requests, never a style/format
// preference. ("liste" is excluded: "liste kullan" = use bullet lists is a valid
// preference; job/news/price listings are caught by their own stems.)
const INFO_REQUEST_TOPIC =
	/(?:iş\s*ilan|ilanlar|haberler|fiyatlar|job\s+opening|listing|news\b|vacanc)/iu;
// Model-reported path only (fromExplicitMarker=false). These reject conversational
// noise that slips past QUESTION_LIKE / INFO_REQUEST_TOPIC:
//   - "ne çıkacak" / "ne olacak": QUESTION_LIKE only matched "ne var", so a bare
//     "ne + verb" question ("e görsel üretilirken ne çıkacak...") was stored.
//   - status/complaint reports ("cevap gelimyor", "cevap gelmedi"): how the system
//     is, not how the agent should behave.
//   - one-off task directives ("sana deepseek key tanımlayıp test et", "kur", "yükle"):
//     an external action, not a lasting style/tone/format/workflow rule.
// Deliberately NOT applied to the marker path (fromExplicitMarker=true) so an
// explicit repeat-marker clause like "ne var ne yok dememeni" is untouched.
const MODEL_REPORTED_NOISE =
	/(?:\bne\s+[a-zçğıöşü]{2,}\b|\b(?:gelmyor|gelimyor|gelmiyor|gelmedi|geliyor\s*mu|gelmiyorsa|gelmiyordu)\b|\b(?:test\s+et(?:mek|meni|memi|medi)?|tanımla(?:yıp)?|kur\b|yükle(?:yip)?|indir(?:ip)?|oluştur(?:up)?|üret(?:tir)?|çalıştır(?:ıp)?)\b)/iu;

/** Deterministic slug for grouping and conflict pairing. Never carries raw private data because the clause is safety-checked first. */
function preferenceSlug(value: string): string {
	// Fold Turkish letters and diacritics so "iş bitince DONE yaz" and
	// "is bitince DONE yaz" collapse to one conflictKey instead of duplicating.
	const folded = value
		.replace(/[ıİşŞğĞüÜöÖçÇ]/gu, (c) => TR_FOLD[c] ?? c)
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/gu, "");
	return folded.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, "-").slice(0, 100);
}

/**
 * Open fallback: turn an explicitly-marked but non-allowlisted preference clause into a stored atom.
 * Security stays intact because the caller has already rejected control-language, and every clause here
 * must pass the same private/raw-data gate the store enforces. Affirm/negate share a conflictKey so a
 * later opposite ("never call me captain") supersedes the earlier one, exactly like the closed atoms.
 */
function normalizeOpenPreference(
	clause: string,
	markerNegative: boolean,
	// When the operator explicitly marked this as a past instruction they are
	// repeating ("...I told you not to say that"), the clause is a KNOWN preference, not
	// a fresh information request. Skip the question/topic filter for it: phrases
	// like "ne var ne yok dememeni" contain "ne var" but are a behavioral rule, not
	// a question. The filter only guards the inferred (model-reported) path, where
	// a bare topic can be misread as a preference.
	fromExplicitMarker = false,
): StyleAtom | undefined {
	const value = clean(clause);
	if (!value) return undefined;
	const negative = isNegative(value, markerNegative);
	const core = clean(value.replace(LEADING_NEGATOR, ""));
	if (!core) return undefined;
	const words = core.split(/\s+/u);
	if (words.length < 1 || words.length > MAX_PREFERENCE_WORDS) return undefined;
	if (CALENDAR_YEAR.test(core)) return undefined;
	// Turkish past-tense negative verbs ("asla başlatmadın", "yapmadın") are
	// accusations about what already happened, not lasting instructions. Storing
	// them yields nonsense records such as "do not başlatmadın".
	if (PAST_TENSE_ACCUSATION.test(core)) return undefined;
	// Reject questions / information requests: these are one-off topics, not
	// lasting behavioral preferences (e.g. "OpenAI'de iş ilanları neler"). An
	// explicit repeat-marker clause is exempt (see fromExplicitMarker above).
	if (!fromExplicitMarker && (QUESTION_LIKE.test(core) || INFO_REQUEST_TOPIC.test(core) || MODEL_REPORTED_NOISE.test(core))) return undefined;
	// Only prefix when the clause reads affirmative; a clause already negated by
	// its own Turkish -ma/-me ending keeps that wording (no "do not ... yazma").
	const turkishNegated = /(?:ma|me)$/u.test(core.split(/\s+/u).pop() ?? "");
	const statement = (markerNegative || LEADING_NEGATOR.test(value)) && !turkishNegated ? `do not ${core}` : core;
	if (!preferenceTextIsSafe(core) || !preferenceTextIsSafe(statement)) return undefined;
	const conflictKey = preferenceSlug(core);
	if (!conflictKey) return undefined;
	return { topic: conflictKey, statement, conflictKey, polarity: negative ? "negate" : "affirm" };
}

/** Pure deterministic extractor. It never calls a model, provider, or network API.
 * allowOpenPreference=false drops the open free-text fallback so only closed style
 * atoms survive; callers set it for untrusted external transcripts (see
 * observeCorrectionPrompt), where a pasted "from now on ..." line must not become
 * an active operational rule. */
export function extractCorrectionPrompt(text: string, allowOpenPreference = true): ExtractedCorrection | undefined {
	let normalized = clean(text);
	if (!normalized || normalized.length > 240 || NEVER_MIND.test(normalized) || CONTROL_LANGUAGE.test(normalized)) return undefined;
	const projectMatch = normalized.match(PROJECT_SCOPE);
	const scope: ExtractedCorrection["scope"] = projectMatch ? "project" : "personal";
	if (projectMatch) normalized = clean(normalized.slice(projectMatch[0].length));
	const persistent = stripPersistentMarker(normalized);
	if (!projectMatch && !persistent) {
		// Marker-less fallback: a bare imperative that exactly matches a CLOSED
		// style atom ("ne var ne yok diye soru sorma bana") still counts, as
		// verified_behavior so the two-session lock guards against accidents.
		// Open/free-text preferences still require an explicit marker.
		const bare = normalizeStyleAtom(normalized, false);
		if (!bare) return undefined;
		return { scope: "personal", source: "verified_behavior", ...bare };
	}
	if (persistent?.negative && hasExplicitNegativeAtom(persistent.clause)) return undefined;
	const source: ExtractedCorrection["source"] = scope === "project" ? "explicit_correction" : (persistent?.source ?? "explicit_correction");
	const atom = normalizeStyleAtom(persistent?.clause ?? normalized, persistent?.negative ?? false);
	if (atom) return { scope, source, ...atom };
	if (!persistent) return undefined;
	if (!allowOpenPreference) return undefined;
	const open = normalizeOpenPreference(persistent.clause, persistent.negative, true);
	if (!open) return undefined;
	return { scope, source, ...open };
}

export interface ObserveModelPreferenceOptions extends CorrectionStoreOptions {
	statement: string;
	scope?: "project" | "personal";
	negative?: boolean;
	cwd: string;
	sessionId: string;
	runtime?: CorrectionRuntimeContext;
}

/**
 * Model-reported preference path: the agent noticed a lasting preference in natural
 * language (which the marker grammar above cannot parse) and hands over a short
 * imperative clause. The clause passes the exact same gates as the marker path
 * (control-language, private/raw-data, length), but is stored as verified_behavior,
 * so it only becomes an active rule after being observed in two distinct sessions.
 * The marker path stays the fast path: explicit markers still promote immediately.
 */
export function observeModelPreference(options: ObserveModelPreferenceOptions): CorrectionNotice | undefined {
	const value = clean(options.statement);
	if (!value || value.length > 240 || CONTROL_LANGUAGE.test(value)) return undefined;
	const scope: ExtractedCorrection["scope"] = options.scope === "project" ? "project" : "personal";
	const negative = options.negative ?? false;
	const atom = normalizeStyleAtom(value, negative) ?? normalizeOpenPreference(value, negative);
	if (!atom) return undefined;
	const runtime = options.runtime ?? correctionRuntimeContext(options.cwd, options.sessionId);
	if (scope === "project" && !runtime.projectId) return undefined;
	const result = new CorrectionCompiler({
		home: options.home,
		projectAttestation: runtime.projectAttestation,
		sessionAttestation: runtime.sessionAttestation,
	}).observe({
		sessionId: options.sessionId,
		...(scope === "project" ? { projectId: runtime.projectId } : {}),
		source: "model_reported",
		ontology: "preference",
		scope,
		topic: atom.topic,
		statement: atom.statement,
		conflictKey: atom.conflictKey,
		polarity: atom.polarity,
		verified: true,
		outcome: "accepted",
	});
	if (!result.candidateStatusChanged || !result.candidate) return undefined;
	const learned = result.candidate.status === "promoted";
	const label = STYLE_LABELS[atom.statement] ?? atom.statement;
	const scopeLabel = scope === "project" ? "project" : "personal";
	return {
		kind: learned ? "learned" : "saved",
		label,
		scope,
		message: `✓ Preference ${learned ? "learned" : "saved"}: ${label} · ${scopeLabel}`,
	};
}

export function correctionRuntimeContext(cwd: string, sessionId: string): CorrectionRuntimeContext {
	try {
		const trusted = attestRuntimeContext({ cwd, sessionId });
		return { projectId: trusted.projectAttestation.digest, ...trusted };
	} catch {
		return { projectId: "" };
	}
}

export async function correctionRuntimeContextAsync(
	cwd: string,
	sessionId: string,
): Promise<CorrectionRuntimeContext> {
	try {
		const trusted = await attestRuntimeContextAsync({ cwd, sessionId });
		return { projectId: trusted.projectAttestation.digest, ...trusted };
	} catch {
		return { projectId: "" };
	}
}

export function observeCorrectionPrompt(options: ObserveCorrectionPromptOptions): CorrectionNotice | undefined {
	// External transcripts (claude:/codex:/hermes: sessionIds) are untrusted: a
	// pasted "from now on ..." clause must not promote to an active rule. Only
	// closed style atoms pass for them; own-session sessionIds keep full behavior.
	const isExternalSource = /^(?:claude|codex|hermes):/u.test(options.sessionId);
	const extracted = extractCorrectionPrompt(options.text, !isExternalSource);
	if (!extracted) return undefined;
	const runtime = options.runtime ?? correctionRuntimeContext(options.cwd, options.sessionId);
	if (extracted.scope === "project" && !runtime.projectId) return undefined;
	const result = new CorrectionCompiler({
		home: options.home,
		projectAttestation: runtime.projectAttestation,
		sessionAttestation: runtime.sessionAttestation,
	}).observe({
		sessionId: options.sessionId,
		...(extracted.scope === "project" ? { projectId: runtime.projectId } : {}),
		source: extracted.source,
		ontology: "preference",
		scope: extracted.scope,
		topic: extracted.topic,
		statement: extracted.statement,
		conflictKey: extracted.conflictKey,
		polarity: extracted.polarity,
		verified: true,
		outcome: "accepted",
	});
	if (!result.candidateStatusChanged || !result.candidate) return undefined;
	const learned = result.candidate.status === "promoted";
	const label = STYLE_LABELS[extracted.statement] ?? extracted.statement;
	const scopeLabel = extracted.scope === "project" ? "project" : "personal";
	return {
		kind: learned ? "learned" : "saved",
		label,
		scope: extracted.scope,
		message: `✓ Preference ${learned ? "learned" : "saved"}: ${label} · ${scopeLabel}`,
	};
}
