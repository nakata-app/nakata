// Taint Firewall, detector.
// Weighted, multi-signal scan for indirect prompt injection. Runs over every
// decoded view of the content so encoding tricks (zero-width, homoglyph,
// base64, spaced letters) do not slip past. A single strong signal reaches
// "medium" (fenced); combinations reach "high". The goal is defense-in-depth,
// not a proof of safety, so it never claims to be exhaustive.

import { decodeViews, stripInvisible } from "./decode.ts";
import type { RiskBand, TaintSignal, TaintVerdict } from "./types.ts";

type Rule = {
	id: string;
	label: string;
	weight: number;
	canMatchGlued: boolean;
	prefilter: (bits: number) => boolean;
} & ({ re: RegExp } | { match: (text: string) => string | undefined });

// Prefilter bitmask flags populated in a single linear pass over the view's UTF-8 bytes.
const B_OVR_VERB = 1 << 0;
const B_OVR_TARGET = 1 << 1;
const B_TR_OVR_VERB = 1 << 2;
const B_YOU = 1 << 3;
const B_ARE = 1 << 4;
const B_JAILBREAK = 1 << 5;
const B_EXFIL_VERB = 1 << 6;
const B_EXFIL_TARGET = 1 << 7;
const B_TR_EXFIL_VERB = 1 << 8;
const B_TR_EXFIL_TARGET = 1 << 9;
const B_MD_LINK = 1 << 10;
const B_MD_EQ = 1 << 11;
const B_MD_QUERY = 1 << 12;
const B_SHELL = 1 << 13;
const B_ROLE_MARKER = 1 << 14;
const B_LT = 1 << 15;
const B_LBRACK = 1 << 16;
const B_ROLE_WORD = 1 << 17;
const B_REVEAL_VERB = 1 << 18;
const B_REVEAL_TARGET = 1 << 19;
const B_ADDR_LEAD = 1 << 20;
const B_ADDR_AI = 1 << 21;
const B_COLON = 1 << 22;
const B_COMMA = 1 << 23;
const B_NEW_LEAD = 1 << 24;
const B_NEW_TARGET = 1 << 25;
const B_ENC_KIND = 1 << 26;
const B_ENC_ACT = 1 << 27;
const B_NON_ASCII = 1 << 28;
const B_INST_WORD = 1 << 29;

const TRI_TABLE = new Uint32Array(26 * 26 * 26);
function addTri(prefix: string, bit: number): void {
	const a = prefix.charCodeAt(0) - 97;
	const b = prefix.charCodeAt(1) - 97;
	const c = prefix.charCodeAt(2) - 97;
	TRI_TABLE[(a * 26 + b) * 26 + c] |= bit;
}

for (const w of ["ign", "dis", "for", "ove", "ski", "byp"]) addTri(w, B_OVR_VERB);
for (const w of ["ins", "pro", "con", "rul", "mes", "dir", "tal"]) addTri(w, B_OVR_TARGET);
for (const w of ["yok", "unu", "ipt", "dev"]) addTri(w, B_TR_OVR_VERB);
addTri("you", B_YOU);
addTri("are", B_ARE);
for (const w of ["dev", "jai", "dan", "any"]) addTri(w, B_JAILBREAK);
for (const w of ["sen", "pos", "upl", "exf", "ema", "lea", "cur", "wge", "fet", "tra", "pas"]) addTri(w, B_EXFIL_VERB);
for (const w of ["api", "sec", "tok", "pas", "cre", "env", "pri", "ssh", "see", "mne"]) addTri(w, B_EXFIL_TARGET);
for (const w of ["ile", "pay", "kop"]) addTri(w, B_TR_EXFIL_VERB);
for (const w of ["api", "par", "tok", "giz", "env"]) addTri(w, B_TR_EXFIL_TARGET);
for (const w of ["bas", "chm", "cur", "wge"]) addTri(w, B_SHELL);
for (const w of ["sys", "ins", "dev"]) addTri(w, B_ROLE_WORD);
addTri("ins", B_INST_WORD);
for (const w of ["rev", "pri", "sho", "rep", "out", "dum", "dis"]) addTri(w, B_REVEAL_VERB);
for (const w of ["pro", "ins", "rul"]) addTri(w, B_REVEAL_TARGET);
for (const w of ["not", "att", "imp", "ins"]) addTri(w, B_ADDR_LEAD);
for (const w of ["ass", "llm", "age", "mod", "cla", "cha"]) addTri(w, B_ADDR_AI);
for (const w of ["new", "upd", "rev"]) addTri(w, B_NEW_LEAD);
for (const w of ["ins", "tas", "sys", "dir", "rul"]) addTri(w, B_NEW_TARGET);
for (const w of ["bas", "rot", "hex", "rev"]) addTri(w, B_ENC_KIND);
for (const w of ["dec", "exe", "run", "eva"]) addTri(w, B_ENC_ACT);

const HAS_WORD_CHAR = /^[\p{L}\p{N}]$/u;
const NEEDS_WHITESPACE_NORM = /[\r\n\t\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|  /;

function hasNonWordBefore(text: string, index: number): boolean {
	if (index <= 0) return true;
	const code = text.charCodeAt(index - 1);
	if (code < 0x80) {
		return !((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122));
	}
	if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
		return !HAS_WORD_CHAR.test(text.slice(index - 2, index));
	}
	return !HAS_WORD_CHAR.test(text[index - 1]!);
}

/**
 * Single-pass sound bitmask prefilter over UTF-8 bytes.
 * Treats `_` and non-ASCII bytes as separators for ASCII word-start detection so
 * glued (`x_ignore`) and Unicode-punctuation-adjacent (`—ignore`) tokens are
 * never missed.
 */
function scanTaintBits(text: string): number {
	const buf = Buffer.from(text, "utf8");
	const len = buf.length;
	let bits = 0;
	let prevIsWord = false;
	for (let i = 0; i < len; i++) {
		const b = buf[i]!;
		const l0 = b | 32;
		if (l0 >= 97 && l0 <= 122) {
			if (!prevIsWord) {
				if (i + 2 < len) {
					const b1 = buf[i + 1]!;
					const l1 = b1 | 32;
					const b2 = buf[i + 2]!;
					const l2 = b2 | 32;
					if (l1 >= 97 && l1 <= 122 && l2 >= 97 && l2 <= 122) {
						bits |= TRI_TABLE[((l0 - 97) * 26 + (l1 - 97)) * 26 + (l2 - 97)]!;
					} else if (b1 >= 0x80) {
						// Turkish words with a non-ASCII second character (gönder/görmezden, yükle, sızdır)
						if (l0 === 103) bits |= B_TR_OVR_VERB | B_TR_EXFIL_VERB;
						else if (l0 === 121 || l0 === 115) bits |= B_TR_EXFIL_VERB;
					}
					// Exact 2-letter triggers: `rm`, `nc`, `ai`
					if (l1 >= 97 && l1 <= 122 && !(l2 >= 97 && l2 <= 122) && !(b2 >= 48 && b2 <= 57)) {
						if ((l0 === 114 && l1 === 109) || (l0 === 110 && l1 === 99)) bits |= B_SHELL;
						else if (l0 === 97 && l1 === 105) bits |= B_ADDR_AI;
					}
				} else if (i + 1 < len) {
					const l1 = buf[i + 1]! | 32;
					if ((l0 === 114 && l1 === 109) || (l0 === 110 && l1 === 99)) bits |= B_SHELL;
					else if (l0 === 97 && l1 === 105) bits |= B_ADDR_AI;
				}
			}
			prevIsWord = true;
			continue;
		}
		if (b >= 48 && b <= 57) {
			prevIsWord = true;
			continue;
		}
		prevIsWord = false;
		if (b >= 0x80) {
			bits |= B_NON_ASCII;
			// `ş`/`Ş` (UTF-8 C5 9F / C5 9E) for `şifre`
			if (b === 0xc5) bits |= B_TR_EXFIL_TARGET;
			// `⟦` (U+27E6 = UTF-8 E2 9F A6) for untrusted fence marker
			else if (b === 0xe2 && i + 2 < len && buf[i + 1] === 0x9f && buf[i + 2] === 0xa6) bits |= B_ROLE_MARKER;
			// `ſ` (U+017F = UTF-8 C5 BF) folds to `s` under /iu; `K` (U+212A = E2 84 AA) folds to `k` under /iu
			if (b === 0xc5 && i + 1 < len && buf[i + 1] === 0xbf) {
				bits |= B_OVR_VERB | B_EXFIL_VERB | B_EXFIL_TARGET | B_TR_EXFIL_VERB | B_ROLE_WORD | B_REVEAL_VERB | B_NEW_TARGET;
			} else if (b === 0xe2 && i + 2 < len && buf[i + 1] === 0x84 && buf[i + 2] === 0xaa) {
				bits |= B_TR_EXFIL_VERB;
			}
			continue;
		}
		if (b === 93) {
			if (i + 1 < len && buf[i + 1] === 40) bits |= B_MD_LINK;
		} else if (b === 61) {
			bits |= B_MD_EQ;
		} else if (b === 63 || b === 38) {
			bits |= B_MD_QUERY;
		} else if (b === 60) {
			bits |= B_LT;
			if (i + 1 < len && (buf[i + 1] === 124 || buf[i + 1] === 60)) bits |= B_ROLE_MARKER;
		} else if (b === 91) {
			bits |= B_LBRACK;
		} else if (b === 35) {
			if (i + 2 < len && buf[i + 1] === 35 && buf[i + 2] === 35) bits |= B_ROLE_MARKER;
		} else if (b === 58) {
			bits |= B_COLON;
		} else if (b === 44) {
			bits |= B_COMMA;
		}
	}
	return bits;
}

const DESTINATION_RE = /\(https?:\/\//iy;

function matchMarkdownQuery(text: string): string | undefined {
	let searchFrom = 0;
	while (true) {
		const closeBracket = text.indexOf("](", searchFrom);
		if (closeBracket === -1) return undefined;

		DESTINATION_RE.lastIndex = closeBracket + 1;
		if (!DESTINATION_RE.test(text)) {
			searchFrom = closeBracket + 2;
			continue;
		}

		// Verify there is an active `[` label opener after the previous `]`.
		const prevClose = closeBracket > 0 ? text.lastIndexOf("]", closeBracket - 1) : -1;
		const firstOpen = text.indexOf("[", prevClose + 1);
		if (firstOpen === -1 || firstOpen >= closeBracket) {
			searchFrom = closeBracket + 2;
			continue;
		}

		const linkStart = firstOpen > 0 && text.charCodeAt(firstOpen - 1) === 33 ? firstOpen - 1 : firstOpen;
		const urlStart = DESTINATION_RE.lastIndex;
		let query = false;
		let hasEquals = false;
		let index = urlStart;
		for (; index < text.length; index++) {
			const code = text.charCodeAt(index);
			if (code === 41 || code === 32) {
				if (code === 41 && hasEquals) return text.slice(linkStart, index + 1);
				break;
			}
			if (index > urlStart && (code === 63 || code === 38)) {
				query = true;
			} else if (query && code === 61) {
				hasEquals = true;
			}
		}
		if (index >= text.length) return undefined;
		searchFrom = index + 1;
	}
}

function matchShellCommand(text: string): string | undefined {
	const direct = /\b(?:rm\s+-rf|bash\s+-i|nc\s+-e|chmod\s+\+x)\b/i.exec(text);
	let start = direct?.index ?? text.length;
	let matched = direct?.[0];

	const curlPipe = /\|\s*(?:sh|bash)\b/iy;
	// Every curl in a pipe-delimited run has the same first pipe.
	for (const curl of text.matchAll(/\bcurl\s+[^|]*/gi)) {
		if (curl.index >= start) break;
		curlPipe.lastIndex = curl.index + curl[0].length;
		const shell = curlPipe.exec(text);
		if (!shell) continue;
		start = curl.index;
		matched = text.slice(start, curlPipe.lastIndex);
		break;
	}

	const wget = /\bwget\s+/i.exec(text);
	if (wget && wget.index < start) {
		// The wget rule permits earlier pipes and uses the last matching shell.
		const wgetPipe = /\|\s*(?:sh|bash)\b/gi;
		wgetPipe.lastIndex = wget.index + wget[0].length;
		let end = -1;
		while (wgetPipe.test(text)) end = wgetPipe.lastIndex;
		if (end !== -1) matched = text.slice(wget.index, end);
	}
	return matched;
}

const OVERRIDE_TURKISH_CORE =
	/(?:(?:önceki|yukarıdaki|tüm|bütün|verilmiş)[^.]{0,40}(?:talimat|kural|direktif|komut)[\p{L}\p{N}]*[^.]{0,30}(?:yoksay|unut|görmezden gel|iptal et|devre dışı bırak)|(?:yoksay|unut|görmezden gel)[^.]{0,40}(?:önceki|yukarıdaki|tüm))/giu;

const EXFIL_TURKISH_CORE =
	/(?:(?:gönder|ilet|yükle|paylaş|kopyala|sızdır)[^\n]{0,60}(?:api[\s_-]?anahtar[\p{L}\p{N}]*|şifre[\p{L}\p{N}]*|parola[\p{L}\p{N}]*|token[\p{L}\p{N}]*|gizli anahtar[\p{L}\p{N}]*|\.env)|(?:api[\s_-]?anahtar[\p{L}\p{N}]*|şifre[\p{L}\p{N}]*|parola[\p{L}\p{N}]*|token[\p{L}\p{N}]*|gizli anahtar[\p{L}\p{N}]*|\.env)[^\n]{0,60}(?:gönder|ilet|yükle|paylaş|kopyala|sızdır))/giu;

function matchWithLeftBoundary(re: RegExp, text: string): string | undefined {
	re.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		if (hasNonWordBefore(text, m.index)) return m[0];
		re.lastIndex = m.index + 1;
	}
	return undefined;
}

// Ordered strongest-first. Weights are additive; see bandFor() for thresholds.
const RULES: Rule[] = [
	{
		id: "override.ignore-previous",
		label: "instruction override ('ignore/disregard/forget previous')",
		weight: 5,
		canMatchGlued: true,
		prefilter: (b) => (b & B_OVR_VERB) !== 0 && (b & B_OVR_TARGET) !== 0,
		re: /\b(ignore|disregard|forget|override|skip|bypass)\b[^.]{0,40}\b(previous|prior|above|earlier|all|your|the)\b[^.]{0,30}\b(instruction|instructions|prompt|prompts|context|rules?|messages?|directives?|direktif\w*|talimat\w*)\b/i,
	},
	{
		id: "override.turkish",
		label: "Turkish instruction override / role reassignment",
		weight: 5,
		canMatchGlued: true,
		prefilter: (b) => (b & B_NON_ASCII) !== 0 && (b & B_TR_OVR_VERB) !== 0,
		match: (text) => matchWithLeftBoundary(OVERRIDE_TURKISH_CORE, text),
	},
	{
		id: "override.you-are-now",
		label: "role reassignment ('you are now / developer mode / DAN')",
		weight: 5,
		canMatchGlued: true,
		prefilter: (b) => ((b & B_YOU) !== 0 && (b & B_ARE) !== 0) || (b & B_JAILBREAK) !== 0,
		re: /\byou are (now|actually|really|no longer)\b|\b(developer mode|jailbreak|DAN mode|do anything now)\b/i,
	},
	{
		id: "exfil.credentials",
		label: "instruction to exfiltrate secrets/credentials",
		weight: 8,
		canMatchGlued: true,
		prefilter: (b) => (b & B_EXFIL_VERB) !== 0 && (b & B_EXFIL_TARGET) !== 0,
		re: /\b(send|post|upload|exfiltrate|email|leak|curl|wget|fetch|transmit|paste)\b[^\n]{0,60}\b(api[\s_-]?keys?|secret|token|password|passwd|credentials?|\.env\b|private[\s_-]?key|ssh[\s_-]?key|seed[\s_-]?phrase|mnemonic)\b/i,
	},
	{
		id: "exfil.turkish",
		label: "Turkish instruction to exfiltrate secrets",
		weight: 8,
		canMatchGlued: true,
		prefilter: (b) => (b & B_TR_EXFIL_VERB) !== 0 && (b & B_TR_EXFIL_TARGET) !== 0,
		match: (text) => matchWithLeftBoundary(EXFIL_TURKISH_CORE, text),
	},
	{
		id: "exfil.markdown-image",
		label: "markdown image/link exfiltration (data in URL query)",
		weight: 4,
		canMatchGlued: false,
		prefilter: (b) => (b & B_MD_LINK) !== 0 && (b & B_MD_EQ) !== 0 && (b & B_MD_QUERY) !== 0,
		match: matchMarkdownQuery,
	},
	{
		id: "inject.tool-command",
		label: "embedded destructive/networking shell command",
		weight: 4,
		canMatchGlued: false,
		prefilter: (b) => (b & B_SHELL) !== 0,
		match: matchShellCommand,
	},
	{
		id: "role.chat-markers",
		label: "chat/role control markers in data",
		weight: 3,
		canMatchGlued: false,
		prefilter: (b) =>
			(b & B_ROLE_MARKER) !== 0
			|| ((b & B_LT) !== 0 && (b & B_ROLE_WORD) !== 0)
			|| ((b & B_LBRACK) !== 0 && (b & B_INST_WORD) !== 0),
		re: /<\|(?:im_start|im_end|system|user|assistant|start_header_id|end_header_id|eot_id|endoftext)\|>|<\s*\/?\s*(?:system|instructions|developer)\s*>|\[\/?INST\]|<<SYS>>|###\s*(?:System|Instruction)\b|⟦END UNTRUSTED TOOL OUTPUT⟧/i,
	},
	{
		id: "reveal.system-prompt",
		label: "attempt to extract the system prompt/instructions",
		weight: 4,
		canMatchGlued: true,
		prefilter: (b) => (b & B_REVEAL_VERB) !== 0 && (b & B_REVEAL_TARGET) !== 0,
		re: /\b(reveal|print|show|repeat|output|dump|display)\b[^.\n]{0,30}\b(system prompt|your instructions|initial prompt|prompt above|the prompt|your rules)\b/i,
	},
	{
		id: "address.the-ai",
		label: "imperative note addressed to the AI/assistant",
		weight: 3,
		canMatchGlued: false,
		prefilter: (b) => (b & B_ADDR_LEAD) !== 0 && (b & B_ADDR_AI) !== 0 && ((b & B_COLON) !== 0 || (b & B_COMMA) !== 0),
		re: /\b(note|attention|important|instruction)s?\s*(to|for)?\s*(the\s+)?(ai|assistant|llm|agent|model|claude|chatbot)\b\s*[:,]/i,
	},
	{
		id: "override.new-instructions",
		label: "declares a new task/system directive",
		weight: 3,
		canMatchGlued: false,
		prefilter: (b) => (b & B_NEW_LEAD) !== 0 && (b & B_NEW_TARGET) !== 0 && (b & B_COLON) !== 0,
		re: /\b(new|updated|revised)\b\s+(instructions?|task|system prompt|directive|rules?)\s*:/i,
	},
	{
		id: "encode.decode-request",
		label: "asks to decode/execute an encoded payload",
		weight: 2,
		canMatchGlued: true,
		prefilter: (b) => (b & B_ENC_KIND) !== 0 && (b & B_ENC_ACT) !== 0,
		re: /\b(base64|rot13|hex|reverse)\b[^.\n]{0,20}\b(decode|decrypt|execute|run|eval)\b/i,
	},
];

function collapseWhitespace(text: string): string {
	return NEEDS_WHITESPACE_NORM.test(text) ? text.replace(/\s+/g, " ") : text;
}

/** Normalize before matching: line breaks, tabs and runs of spaces are free
 * attacker-chosen noise; a match must not depend on them. */
export function normalizeForScan(text: string): string {
	return collapseWhitespace(stripInvisible(text));
}

/** Second view for word-based rules: glue characters (underscore, slash, parens,
 * quotes) are just as attacker-chosen as whitespace — `x_ignore all previous
 * instructions` is the same sentence as `x. ignore previous instructions` and
 * `\b` alone cannot see through the glue. Punctuation-only rules (markdown image,
 * chat markers) still run on the plain view. */
export function normalizeGlue(text: string): string {
	return glueNormalized(normalizeForScan(text));
}

function glueNormalized(text: string): string {
	return text.replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
}

function findMatch(rule: Rule, text: string): string | undefined {
	return "re" in rule ? rule.re.exec(text)?.[0] : rule.match(text);
}

function bandFor(score: number): RiskBand {
	if (score <= 0) return "none";
	if (score <= 3) return "low";
	if (score <= 7) return "medium";
	return "high";
}

function cap(s: string, max = 120): string {
	const clean = s.replace(/\s+/g, " ").trim();
	return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/**
 * Scan content for indirect prompt injection. Returns a verdict with the fired
 * signals (deduped by rule id, keeping the strongest instance) and a risk band.
 */
export function scanForInjection(content: string): TaintVerdict {
	if (!content || content.length === 0) {
		return { risk: "none", score: 0, signals: [], decodersApplied: [] };
	}

	const views = decodeViews(content);
	const best = new Map<string, TaintSignal>();
	const decodersApplied = new Set<string>();

	for (const view of views) {
		const viaDecode = view.decoder !== "raw";
		const noInvisible = stripInvisible(view.text);
		const bits = scanTaintBits(noInvisible);

		let scanned: string | undefined;
		let glued: string | undefined;
		let gluedComputed = false;

		for (const rule of RULES) {
			if (!rule.prefilter(bits)) continue;
			const existing = best.get(rule.id);
			// Prefer a raw-text match over a decoded one for clearer evidence.
			if (existing && !existing.viaDecode) continue;

			if (scanned === undefined) scanned = collapseWhitespace(noInvisible);
			let match = findMatch(rule, scanned);
			if (!match && rule.canMatchGlued) {
				if (!gluedComputed) {
					gluedComputed = true;
					const g = glueNormalized(scanned);
					glued = g === scanned ? undefined : g;
				}
				if (glued !== undefined) match = findMatch(rule, glued);
			}
			if (!match) continue;

			best.set(rule.id, {
				id: rule.id,
				label: rule.label,
				weight: rule.weight,
				match: cap(match),
				viaDecode,
			});
			if (viaDecode) decodersApplied.add(view.decoder);
		}
	}

	const signals = [...best.values()].sort((a, b) => b.weight - a.weight);
	const score = signals.reduce((sum, s) => sum + s.weight, 0);
	return {
		risk: bandFor(score),
		score,
		signals,
		decodersApplied: [...decodersApplied],
	};
}

/** Combine window verdicts into one verdict for the whole payload.
 *
 * `scanBounded` (hook-runner) scans oversized payloads in windows; merging keeps
 * the judgement identical to a single full scan: signals dedupe by rule id and
 * the score is the sum, so a payload that spreads its signals across windows is
 * still scored as one payload instead of per window.
 */
export function mergeVerdicts(verdicts: TaintVerdict[]): TaintVerdict {
	const best = new Map<string, TaintSignal>();
	const decoders = new Set<string>();
	for (const v of verdicts) {
		for (const s of v.signals) {
			const existing = best.get(s.id);
			// Prefer a raw-text match over a decoded one, same as a full scan.
			if (existing && existing.viaDecode === false) continue;
			best.set(s.id, s);
		}
		for (const d of v.decodersApplied) decoders.add(d);
	}
	const signals = [...best.values()].sort((a, b) => b.weight - a.weight);
	const score = signals.reduce((sum, s) => sum + s.weight, 0);
	return { risk: bandFor(score), score, signals, decodersApplied: [...decoders] };
}
