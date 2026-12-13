// Instruction Compiler — deterministic pattern layer.
//
// The cheap, no-LLM first pass (§35, §59). It handles the high-frequency
// conversational moves — "geri al", "ui'a dokunma", "dependency ekleme",
// "sadece şunu düzelt", "bunu koru", "başka çözüm dene" — in both Turkish and
// English, tolerating typos and mixed language (§48, §49). When these fire with
// high confidence the interpreter can skip the model call entirely; when a
// message is ambiguous, `needsModel` is true and the LLM fills the gap.
//
// This never invents product requirements (§8); it only classifies iteration
// intent and extracts explicit constraints/targets the user literally stated.

import type { IterationType, Persistence, SemanticDelta } from "./types.ts";

/** Normalize for matching: lowercase, strip Turkish diacritics so "düzelt" and
 *  "duzelt" match, collapse whitespace. Typo tolerance is intentional (§49). */
export function normalize(text: string): string {
	return text
		.toLocaleLowerCase("tr")
		.replace(/ı/g, "i")
		.replace(/[çğ]/g, (c) => (c === "ç" ? "c" : "g"))
		.replace(/[öo]/g, "o")
		.replace(/[üu]/g, "u")
		.replace(/ş/g, "s")
		.replace(/\s+/g, " ")
		.trim();
}

interface PatternHit {
	types: IterationType[];
	constraints?: { text: string; persistence: Persistence }[];
	removeConstraints?: string[];
	preserve?: string[];
	revert?: boolean;
	outOfScopeOnly?: string[];
	confidence: number;
}

/** Revert-family phrases. Presence means "undo something" — WHAT is resolved
 *  later against git/attempt state, never a blind reset (§15). */
const REVERT_RE =
	/\b(geri al|geri don|eski hal|onceki (hal|surum|versiyon)|ilk versiyon|revert|undo|rollback|geri getir|iptal et)\b/;

/** "This wasn't it / do it another way" → alternative approach, not a new goal. */
const ALT_RE =
	/\b(olmadi|olmuyor|boyle degil|baska (sekilde|turlu|cozum|yol)|farkli (bir )?(sekilde|cozum)|calismadi|yine (patliyor|bozuk)|different (approach|way|solution)|another (approach|way)|try again differently)\b/;

/** "Don't add dependencies" — a persistent constraint (§6). Typo-tolerant:
 *  `dep[a-z]*nc` matches dependency/depedency/dependencies/dependanc, in TR
 *  ("... ekleme/kullanma") and EN ("no/don't add ...") framings alike. */
const NO_DEPS_RE = /dep[a-z]*nc[a-z]*\s*(ekleme|kullanma)|(no (new )?|don'?t add (a |any )?|without (adding )?)dep[a-z]*nc|paket ekleme|kutuphane ekleme/;

/** "Don't touch X / only change X" style scope + constraint capture. */
const DONT_TOUCH_TR_RE = /\b([a-z0-9_./-]+)(?:['`][a-z]+)?(?:\s+dosyasin[ae])?\s+dokunma\b/;
const DONT_TOUCH_EN_RE = /\b(?:don'?t|do not)\s+(?:touch|modify|edit)\s+([a-z0-9_./-]+)\b/;
const GENERIC_TOUCH_EXCLUSIONS = new Set([
	"ui", "api", "schema", "migration", "migrations", "generated",
	"it", "this", "that", "the", "database", "interface",
]);
// "keep this / preserve it" — a POSITIVE protect signal. Distinct from a bare
// "X dokunma" (which is a constraint captured by DONT_TOUCH_RE, not a preserve).
const KEEP_RE = /\b(bunu koru|bu kalsin|oldugu gibi kalsin|preserve (this|it)|keep (this|it)( as is)?|don'?t change (this|it)|leave (this|it) (as is|alone))\b/;
const ONLY_RE = /\b(sadece|yalnizca|only|just) ([a-z0-9_./ -]{2,40}?)('?[iu]| bug'?[iu]?)? (duzelt|coz|degistir|fix|change|solve)/;

/** "It's fixed now / this is better, keep it" → protect the successful part (§14). */
const PRESERVE_SUCCESS_RE =
	/\b(duzeldi|iyi oldu|calisti|bu daha iyi|simdi iyi|now (works|fixed|better)|this is better|tamam .* kalsin)\b/;

/** Constraint families that persist across iterations (§6). */
const PERSISTENT_CONSTRAINT_RES: { re: RegExp; text: string }[] = [
	{ re: /\bui'?a dokunma|ui degistirme|(?:don'?t|do not) (modify|change|touch|edit) (the )?ui|arayuzu? degistirme\b/, text: "Do not modify the UI" },
	{ re: /\bapi('?[iy])? (bozma|degistirme)|don'?t change (the )?api|backward compat|geriye (donuk )?uyumlu\b/, text: "Preserve the existing public API / backward compatibility" },
	{ re: /\bmigration('?a)? dokunma|(?:don'?t|do not) touch migrations\b/, text: "Do not touch migrations" },
	{ re: /\bcommit etme|don'?t commit\b/, text: "Do not commit" },
	{ re: /\bpush etme|don'?t push\b/, text: "Do not push" },
	{ re: /\bschema('?y[ıi])? (bozma|degistirme)|don'?t (change|modify) (the )?schema\b/, text: "Do not modify the database schema" },
	{ re: /\bgenerated .* (dokunma|degistirme)|don'?t (edit|touch) generated\b/, text: "Do not modify generated files" },
	{ re: /\bmimari(yi)? (bozma|koru)|maintain (existing )?architecture|keep architecture\b/, text: "Maintain the existing architecture" },
	{ re: /\bkucuk (bir )?(diff|degisiklik)|smallest (possible )?diff|minimal diff\b/, text: "Keep the diff as small as possible" },
];

/** "Now you may add zod / it's ok to change the button" → lifts a prior blanket
 *  restriction for a specific thing (§7). */
const OVERRIDE_RE =
	/\b(gerekirse|artik|now you (can|may)|if needed( you (can|may))?|it'?s ok to)\b.*\b(ekle\w*|degistir\w*|add\w*|change\w*|use\w*|kullan\w*|modify\w*|edit\w*|touch\w*|commit\w*|push\w*|duzenle\w*|dokun\w*)\b/;

/** Run all deterministic patterns. Returns a partial delta plus a signal for
 *  whether the model is still needed to disambiguate. */
export function matchPatterns(rawText: string): {
	partial: Partial<SemanticDelta>;
	needsModel: boolean;
	confidence: number;
} {
	const t = normalize(rawText);
	const hit: PatternHit = { types: [], confidence: 0 };
	const constraints: { text: string; persistence: Persistence }[] = [];
	const preserve: string[] = [];
	const removeConstraints: string[] = [];
	const outOfScope: string[] = [];

	for (const { re, text } of PERSISTENT_CONSTRAINT_RES) {
		if (re.test(t)) {
			constraints.push({ text, persistence: "persistent" });
			hit.types.push("ADD_CONSTRAINT");
		}
	}
	if (NO_DEPS_RE.test(t)) {
		constraints.push({ text: "Do not add new dependencies", persistence: "persistent" });
		hit.types.push("ADD_CONSTRAINT");
	}
	const dt = t.match(DONT_TOUCH_TR_RE) ?? t.match(DONT_TOUCH_EN_RE);
	const target = dt?.[1];
	if (target && target.length > 1 && !GENERIC_TOUCH_EXCLUSIONS.has(target)) {
		constraints.push({ text: `Do not modify ${target}`, persistence: "persistent" });
		outOfScope.push(target);
		hit.types.push("ADD_CONSTRAINT");
	}
	let revert = false;
	if (REVERT_RE.test(t)) {
		revert = true;
		hit.types.push("REVERT");
	}
	if (ALT_RE.test(t)) hit.types.push("ALTERNATIVE_APPROACH");
	if (OVERRIDE_RE.test(t)) {
		removeConstraints.push(rawText.trim());
		hit.types.push("REMOVE_CONSTRAINT");
	}
	if (PRESERVE_SUCCESS_RE.test(t) || KEEP_RE.test(t)) {
		preserve.push(rawText.trim());
		hit.types.push("REFINE");
	}
	// Dedup constraints by text so "ui'a dokunma" does not yield both the
	// canonical "Do not modify the UI" and a generic "Do not modify ui".
	const seen = new Set<string>();
	const deduped: typeof constraints = [];
	for (const c of constraints) {
		const key = c.text.toLowerCase().replace(/\s+/g, " ");
		// Drop a generic "do not modify <x>" when a canonical UI/api rule for the
		// same token already exists.
		if (/^do not modify (ui|api|schema)$/.test(key)) continue;
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(c);
	}
	constraints.length = 0;
	constraints.push(...deduped);
	const only = t.match(ONLY_RE);
	if (only && only[2]) hit.types.push("REDUCE_SCOPE");

	const partial: Partial<SemanticDelta> = {};
	if (hit.types.length) partial.iterationTypes = Array.from(new Set(hit.types));
	if (constraints.length) partial.addConstraints = constraints.map((c) => ({ ...c, confidence: 1 }));
	if (removeConstraints.length) partial.removeConstraints = removeConstraints;
	if (preserve.length) partial.preserve = preserve;
	if (outOfScope.length) partial.scopeOutOfScope = outOfScope;
	if (revert) partial.revertTarget = { type: "last_change", confidence: 0.7 };

	// Confidence: constraint/keep/dep patterns are literal and reliable; revert
	// and alternative are directional but need the model to resolve the target
	// and to phrase the current instruction. A message with NO pattern hit at
	// all must go to the model.
	const literalCount = constraints.length + preserve.length + removeConstraints.length;
	const anyHit = hit.types.length > 0;
	const confidence = anyHit ? Math.min(1, 0.5 + 0.15 * literalCount) : 0;
	// The model is needed to: resolve a revert target, phrase the current
	// instruction, or when nothing matched. Pure constraint additions with no
	// directional verb can skip it.
	const needsModel = !anyHit || revert || hit.types.includes("ALTERNATIVE_APPROACH");

	return { partial, needsModel, confidence };
}
