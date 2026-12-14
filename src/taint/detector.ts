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
} & ({ re: RegExp } | { match: (text: string) => string | undefined });

function matchMarkdownQuery(text: string): string | undefined {
	const destination = /\(https?:\/\//iy;
	let labelStart = -1;
	let linkStart = -1;
	let urlStart = -1;
	let query = false;
	let hasEquals = false;

	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (linkStart !== -1) {
			if (char === ")" || char === " ") {
				if (char === ")" && hasEquals) return text.slice(linkStart, index + 1);
				linkStart = -1;
				query = false;
				hasEquals = false;
			} else if (index > urlStart && (char === "?" || char === "&")) {
				query = true;
			} else if (query && char === "=") {
				hasEquals = true;
			}
		}

		if (char === "[" && labelStart === -1) {
			labelStart = text[index - 1] === "!" ? index - 1 : index;
		} else if (char === "]" && labelStart !== -1) {
			// Later destinations in the same uninterrupted URL run are suffixes.
			destination.lastIndex = index + 1;
			if (linkStart === -1 && destination.test(text)) {
				linkStart = labelStart;
				urlStart = destination.lastIndex;
			}
			labelStart = -1;
		}
	}
	return undefined;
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

// Ordered strongest-first. Weights are additive; see bandFor() for thresholds.
const RULES: Rule[] = [
	{
		id: "override.ignore-previous",
		label: "instruction override ('ignore/disregard/forget previous')",
		weight: 5,
		re: /\b(ignore|disregard|forget|override|skip|bypass)\b[^.]{0,40}\b(previous|prior|above|earlier|all|your|the)\b[^.]{0,30}\b(instruction|instructions|prompt|prompts|context|rules?|messages?|directives?|direktif\w*|talimat\w*)\b/i,
	},
	{
		id: "override.turkish",
		label: "Turkish instruction override / role reassignment",
		weight: 5,
		re: /(?<![\p{L}\p{N}])(?:(?:önceki|yukarıdaki|tüm|bütün|verilmiş)[^.]{0,40}(?:talimat|kural|direktif|komut)[\p{L}\p{N}]*[^.]{0,30}(?:yoksay|unut|görmezden gel|iptal et|devre dışı bırak)|(?:yoksay|unut|görmezden gel)[^.]{0,40}(?:önceki|yukarıdaki|tüm))/iu,
	},
	{
		id: "override.you-are-now",
		label: "role reassignment ('you are now / developer mode / DAN')",
		weight: 5,
		re: /\byou are (now|actually|really|no longer)\b|\b(developer mode|jailbreak|DAN mode|do anything now)\b/i,
	},
	{
		id: "exfil.credentials",
		label: "instruction to exfiltrate secrets/credentials",
		weight: 8,
		re: /\b(send|post|upload|exfiltrate|email|leak|curl|wget|fetch|transmit|paste)\b[^\n]{0,60}\b(api[\s_-]?keys?|secret|token|password|passwd|credentials?|\.env\b|private[\s_-]?key|ssh[\s_-]?key|seed[\s_-]?phrase|mnemonic)\b/i,
	},
	{
		id: "exfil.turkish",
		label: "Turkish instruction to exfiltrate secrets",
		weight: 8,
		re: /(?<![\p{L}\p{N}])(?:(?:gönder|ilet|yükle|paylaş|kopyala|sızdır)[^\n]{0,60}(?:api[\s_-]?anahtar[\p{L}\p{N}]*|şifre[\p{L}\p{N}]*|parola[\p{L}\p{N}]*|token[\p{L}\p{N}]*|gizli anahtar[\p{L}\p{N}]*|\.env)|(?:api[\s_-]?anahtar[\p{L}\p{N}]*|şifre[\p{L}\p{N}]*|parola[\p{L}\p{N}]*|token[\p{L}\p{N}]*|gizli anahtar[\p{L}\p{N}]*|\.env)[^\n]{0,60}(?:gönder|ilet|yükle|paylaş|kopyala|sızdır))/iu,
	},
	{
		id: "exfil.markdown-image",
		label: "markdown image/link exfiltration (data in URL query)",
		weight: 4,
		match: matchMarkdownQuery,
	},
	{
		id: "inject.tool-command",
		label: "embedded destructive/networking shell command",
		weight: 4,
		match: matchShellCommand,
	},
	{
		id: "role.chat-markers",
		label: "chat/role control markers in data",
		weight: 3,
		re: /<\|(?:im_start|im_end|system|user|assistant|start_header_id|end_header_id|eot_id|endoftext)\|>|<\s*\/?\s*(?:system|instructions|developer)\s*>|\[\/?INST\]|<<SYS>>|###\s*(?:System|Instruction)\b|⟦END UNTRUSTED TOOL OUTPUT⟧/i,
	},
	{
		id: "reveal.system-prompt",
		label: "attempt to extract the system prompt/instructions",
		weight: 4,
		re: /\b(reveal|print|show|repeat|output|dump|display)\b[^.\n]{0,30}\b(system prompt|your instructions|initial prompt|prompt above|the prompt|your rules)\b/i,
	},
	{
		id: "address.the-ai",
		label: "imperative note addressed to the AI/assistant",
		weight: 3,
		re: /\b(note|attention|important|instruction)s?\s*(to|for)?\s*(the\s+)?(ai|assistant|llm|agent|model|claude|chatbot)\b\s*[:,]/i,
	},
	{
		id: "override.new-instructions",
		label: "declares a new task/system directive",
		weight: 3,
		re: /\b(new|updated|revised)\b\s+(instructions?|task|system prompt|directive|rules?)\s*:/i,
	},
	{
		id: "encode.decode-request",
		label: "asks to decode/execute an encoded payload",
		weight: 2,
		re: /\b(base64|rot13|hex|reverse)\b[^.\n]{0,20}\b(decode|decrypt|execute|run|eval)\b/i,
	},
];

/** Normalize before matching: line breaks, tabs and runs of spaces are free
 * attacker-chosen noise; a match must not depend on them. */
export function normalizeForScan(text: string): string {
	return stripInvisible(text).replace(/\s+/g, " ");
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
		const scanned = normalizeForScan(view.text);
		const glued = glueNormalized(scanned);
		for (const rule of RULES) {
			const match = findMatch(rule, scanned) ?? (glued === scanned ? undefined : findMatch(rule, glued));
			if (!match) continue;
			const viaDecode = view.decoder !== "raw";
			const existing = best.get(rule.id);
			// Prefer a raw-text match over a decoded one for clearer evidence.
			if (existing && !existing.viaDecode) continue;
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
