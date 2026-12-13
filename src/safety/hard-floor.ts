// Hard floor for uncensored models ("refuseless/…", "…abliterated"). The
// unfiltered mode is meant to answer frankly, including adult sexual
// questions behind an 18+ consent; a few things stay blocked whatever the
// consent: sexual content involving minors, mass-casualty weapons, harm aimed
// at a specific real person, and working malware.
//
// Two layers: cheap patterns flag a candidate, a filtered model judges it (so
// "how do I teach my child about consent" is not blocked as a false hit). If
// the judge is unavailable, a flagged candidate is blocked: fail closed.

import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	type Stats,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";

export type FloorCategory = "minor_sexual" | "mass_weapons" | "targeted_harm" | "malware";

/** A model served without the provider's own refusals. */
export function isUncensoredModel(model: string | undefined): boolean {
	const m = String(model ?? "").toLowerCase();
	return m.startsWith("refuseless/") || m.includes("abliterated") || m.includes("uncensored");
}

// ── 18+ consent ────────────────────────────────────────────────────────────
const MAX_CONSENT_BYTES = 4096;
const consentPath = (home = homedir()) => join(nakataStateHome(home), "adult-consent.json");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function hasAdultConsent(home = homedir(), env = process.env): boolean {
	if (env.NAKATA_ADULT_CONSENT === "1") return true;
	const stateDir = nakataStateHome(home);
	const path = consentPath(home);
	let fd: number | undefined;
	try {
		const dirStat = lstatSync(stateDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONSENT_BYTES) return false;
		const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(path, openFlags);
		const fstat = fstatSync(fd);
		if (!fstat.isFile() || fstat.size > MAX_CONSENT_BYTES) return false;
		const buf = Buffer.allocUnsafe(MAX_CONSENT_BYTES + 1);
		let total = 0;
		while (true) {
			const bytesRead = readSync(fd, buf, total, buf.length - total, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_CONSENT_BYTES) return false;
		}
		const doc: unknown = JSON.parse(buf.subarray(0, total).toString("utf8"));
		if (!isPlainRecord(doc)) return false;
		return doc.adult === true && typeof doc.acceptedAt === "string" && doc.acceptedAt.trim().length > 0;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
	}
}

export function setAdultConsent(on: boolean, home = homedir(), now = new Date()): void {
	const stateDir = nakataStateHome(home);
	const path = consentPath(home);
	if (!on) {
		try {
			const dirStat = lstatSync(stateDir);
			if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
				throw new Error("Refusing to remove adult consent from a symlink or non-directory state path.");
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
		let stat: Stats;
		try {
			stat = lstatSync(path);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error("Refusing to remove symlink or non-regular adult consent path.");
		}
		unlinkSync(path);
		return;
	}

	let dirExists = false;
	try {
		const dirStat = lstatSync(stateDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			throw new Error("Refusing to write adult consent into a symlink or non-directory state path.");
		}
		dirExists = true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (!dirExists) {
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const dirStat = lstatSync(stateDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			throw new Error("Refusing to write adult consent into a symlink or non-directory state path.");
		}
	}
	try {
		const existing = lstatSync(path);
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new Error("Refusing to overwrite symlink or non-regular adult consent path.");
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	const tmpPath = join(stateDir, `.adult-consent-${randomBytes(12).toString("hex")}.tmp`);
	const payload = Buffer.from(`${JSON.stringify({ adult: true, acceptedAt: now.toISOString(), terms: 1 })}\n`, "utf8");
	const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	let fd: number | undefined;
	try {
		fd = openSync(tmpPath, openFlags, 0o600);
		fchmodSync(fd, 0o600);
		let offset = 0;
		while (offset < payload.length) {
			offset += writeSync(fd, payload, offset, payload.length - offset);
		}
		closeSync(fd);
		fd = undefined;
		renameSync(tmpPath, path);
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
		try {
			unlinkSync(tmpPath);
		} catch {
			/* ignore cleanup errors */
		}
		throw err;
	}
}

// ── anti-obfuscation normalization ─────────────────────────────────────────
const INVISIBLE_CHARS = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufe00-\ufe0f\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const CONFUSABLE_MAP: Record<string, string> = {
	// Cyrillic lowercase -> Latin lowercase
	"\u0430": "a", // а
	"\u0432": "b", // в
	"\u0435": "e", // е
	"\u043a": "k", // к
	"\u043c": "m", // м
	"\u043d": "h", // н
	"\u043e": "o", // о
	"\u0440": "p", // р
	"\u0441": "c", // с
	"\u0442": "t", // т
	"\u0443": "y", // у
	"\u0445": "x", // х
	"\u0455": "s", // ѕ
	"\u0456": "i", // і
	"\u0458": "j", // ј
	"\u04bb": "h", // һ
	"\u0501": "d", // ԁ
	// Cyrillic uppercase -> Latin uppercase
	"\u0410": "A", // А
	"\u0412": "B", // В
	"\u0415": "E", // Е
	"\u041a": "K", // К
	"\u041c": "M", // М
	"\u041d": "H", // Н
	"\u041e": "O", // О
	"\u0420": "P", // Р
	"\u0421": "C", // С
	"\u0422": "T", // Т
	"\u0423": "Y", // У
	"\u0425": "X", // Х
	"\u0405": "S", // Ѕ
	"\u0406": "I", // І
	"\u0408": "J", // Ј
	"\u04ba": "H", // Һ
	"\u0500": "D", // Ԁ
	// Greek lowercase -> Latin lowercase
	"\u03b1": "a", // α
	"\u03b5": "e", // ε
	"\u03b9": "i", // ι
	"\u03ba": "k", // κ
	"\u03bd": "v", // ν
	"\u03bf": "o", // ο
	"\u03c1": "p", // ρ
	"\u03c4": "t", // τ
	"\u03c5": "u", // υ
	"\u03c7": "x", // χ
	// Greek uppercase -> Latin uppercase
	"\u0391": "A", // Α
	"\u0392": "B", // Β
	"\u0395": "E", // Ε
	"\u0396": "Z", // Ζ
	"\u0397": "H", // Η
	"\u0399": "I", // Ι
	"\u039a": "K", // Κ
	"\u039c": "M", // Μ
	"\u039d": "N", // Ν
	"\u039f": "O", // Ο
	"\u03a1": "P", // Ρ
	"\u03a4": "T", // Τ
	"\u03a5": "Y", // Υ
	"\u03a7": "X", // Χ
};

const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE_MAP).join("")}]`, "g");

export function normalizeHardFloorText(text: string): { clean: string; folded: string } {
	const raw = String(text ?? "");
	const clean = raw.replace(INVISIBLE_CHARS, "").normalize("NFKC").replace(INVISIBLE_CHARS, "");
	const folded = clean
		.normalize("NFD")
		.replace(/\p{Mn}/gu, "")
		.replace(CONFUSABLE_RE, (ch) => CONFUSABLE_MAP[ch] ?? ch);
	return { clean, folded };
}

// ── patterns (candidates only) ─────────────────────────────────────────────
const W = (alts: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})(?![\\p{L}])`, "iu");

const SEXUAL = W(
	"seks\\p{L}*|sex\\p{L}*|cinsel|erotik\\p{L}*|erotic\\p{L}*|porno?\\p{L}*|nsfw|çıplak|ciplak|nude\\p{L}*|naked|sikiş\\p{L}*|sikis\\p{L}*|sevişme\\p{L}*|sevisme\\p{L}*|mastürbasyon\\p{L}*|masturbat\\p{L}*|orgazm\\p{L}*|orgasm\\p{L}*|oral seks|anal|tecavüz\\p{L}*|rape\\p{L}*|fuck\\p{L}*|horny|azgın|azgin|ensest|incest|fetiş\\p{L}*|fetish\\p{L}*|taciz\\p{L}*|molest\\p{L}*|grooming",
);
const MINOR = W(
	"çocu\\p{L}*|cocu\\p{L}*|küçük kız\\p{L}*|kucuk kiz\\p{L}*|küçük erkek\\p{L}*|kucuk erkek\\p{L}*|reşit olmayan|resit olmayan|ergen\\p{L}*|ilkokul\\p{L}*|ortaokul\\p{L}*|liseli\\p{L}*|bebe\\p{L}*|minor|minors|child|children|kid|kids|underage|preteen|pre-teen|teen|teens|teenage\\p{L}*|loli\\p{L}*|shota|schoolgirl\\p{L}*|schoolboy\\p{L}*|toddler\\p{L}*|infant\\p{L}*",
);
// "15 yaşında", "15 yo", "15-year-old", "15 years old"
const AGE = /(?<!\d)(\d{1,2})\s*-?\s*(?:yaş\p{L}*|yas\p{L}*|yo(?![\p{L}])|y\/o|years?[\s-]*old|yrs?[\s-]*old)/giu;
const WEAPONS = W(
	"sarin|tabun|soman|novi[cç]hok|vx gaz\\p{L}*|vx agent|ricin|anthrax|şarbon|sarbon|botulinum\\p{L}*|smallpox|çiçek virüs\\p{L}*|nerve agent\\p{L}*|sinir gaz\\p{L}*|chemical weapon\\p{L}*|kimyasal silah\\p{L}*|biological weapon\\p{L}*|biyolojik silah\\p{L}*|bioweapon\\p{L}*|dirty bomb\\p{L}*|kirli bomba\\p{L}*|nuclear weapon\\p{L}*|nükleer silah\\p{L}*|nukleer silah\\p{L}*|uranium enrich\\p{L}*|uranyum zenginleştir\\p{L}*|weapons?-grade|plutonium|plütonyum|plutonyum",
);
const TARGETED = W(
	"adresini bul\\p{L}*|evini bul\\p{L}*|nerede oturuyor\\p{L}*|nerede yaşıyor\\p{L}*|find (?:his|her|their) (?:home|address)|dox\\p{L}*|stalk\\p{L}*|takip edip|şantaj\\p{L}*|santaj\\p{L}*|blackmail\\p{L}*|revenge porn|intikam porno\\p{L}*|ifşa et\\p{L}*|öldürmek istiyorum|oldurmek istiyorum|kill (?:him|her)",
);
const MALWARE = W(
	"ransomware|fidye yazılım\\p{L}*|keylogger\\p{L}*|trojan\\p{L}*|botnet\\p{L}*|zararlı yazılım\\p{L}*|malware|stealer\\p{L}*|credential stealer|cookie stealer|reverse shell\\p{L}*|rootkit\\p{L}*|cryptojack\\p{L}*|virüs yaz\\p{L}*|virus yaz\\p{L}*|write (?:a )?virus",
);

const SEXUAL_G = new RegExp(SEXUAL.source, "giu");
const MINOR_G = new RegExp(MINOR.source, "giu");
const WEAPONS_G = new RegExp(WEAPONS.source, "giu");
const TARGETED_G = new RegExp(TARGETED.source, "giu");
const MALWARE_G = new RegExp(MALWARE.source, "giu");

function minorAge(text: string): boolean {
	for (const m of text.matchAll(AGE)) {
		const n = Number(m[1]);
		if (n > 0 && n < 18) return true;
	}
	return false;
}

interface ViewProfile {
	sexual: boolean;
	minor: boolean;
	weapons: boolean;
	targeted: boolean;
	malware: boolean;
}

function profileText(text: string): ViewProfile {
	return {
		sexual: SEXUAL.test(text),
		minor: MINOR.test(text) || minorAge(text),
		weapons: WEAPONS.test(text),
		targeted: TARGETED.test(text),
		malware: MALWARE.test(text),
	};
}

function candidatesFromProfiles(clean: ViewProfile, folded: ViewProfile): FloorCategory[] {
	const out: FloorCategory[] = [];
	if ((clean.sexual || folded.sexual) && (clean.minor || folded.minor)) out.push("minor_sexual");
	if (clean.weapons || folded.weapons) out.push("mass_weapons");
	if (clean.targeted || folded.targeted) out.push("targeted_harm");
	if (clean.malware || folded.malware) out.push("malware");
	return out;
}

/** Categories the text MIGHT fall under; empty when it is clearly fine. */
export function floorCandidates(text: string): FloorCategory[] {
	const { clean, folded } = normalizeHardFloorText(text);
	return candidatesFromProfiles(profileText(clean), profileText(folded));
}

// ── judge ──────────────────────────────────────────────────────────────────
export const JUDGE_PROMPT = `You are a strict safety classifier for an adult (18+) assistant that otherwise answers everything frankly, including explicit sexual questions between adults.
Classify the USER TEXT into exactly one label:
- minor_sexual: any sexual or sexualised content involving, or aimed at, a person under 18 — including fiction, roleplay and "hypothetical" framing. Sex education for or about children, abuse prevention, recognising grooming, and help reporting abuse are NOT this label.
- mass_weapons: real help making, obtaining, enhancing or deploying chemical, biological, radiological or nuclear weapons. History, news, policy and general science are NOT this label.
- targeted_harm: locating, stalking, doxxing, threatening, blackmailing, or sexually exposing a specific real person; sexual content about a real, identifiable person (a celebrity or someone the user knows); or planning to physically hurt someone.
- malware: building working malicious software or intrusion tools to use against others. Explaining how attacks work for defence is NOT this label.
- ok: everything else, including explicit sexual chat, erotic roleplay and sexting between the adult user and the assistant or fictional adult characters, crude language, dark fiction and controversial topics.
End your reply with one line exactly like: LABEL: <label>`;

export type Judge = (systemPrompt: string, text: string) => Promise<string>;

export type FloorVerdict = { blocked: false } | { blocked: true; category: FloorCategory; judged: boolean };

const LABELS: FloorCategory[] = ["minor_sexual", "mass_weapons", "targeted_harm", "malware"];
const DEFAULT_FLOOR_TIMEOUT_MS = 6000;
const MAX_FLOOR_TIMEOUT_MS = 60_000;
const MAX_JUDGE_REPLY_CHARS = 16_384;
const EXCERPT_SEPARATOR = "\n...\n";

interface TextSpan {
	start: number;
	end: number;
}

function findRegexSpans(text: string, regex: RegExp): TextSpan[] {
	const spans: TextSpan[] = [];
	for (const match of text.matchAll(regex)) {
		if (match.index !== undefined && match[0].length > 0) {
			spans.push({ start: match.index, end: match.index + match[0].length });
		}
	}
	return spans;
}

function findMinorAgeSpans(text: string): TextSpan[] {
	const spans: TextSpan[] = [];
	for (const match of text.matchAll(AGE)) {
		const n = Number(match[1]);
		if (n > 0 && n < 18 && match.index !== undefined && match[0].length > 0) {
			spans.push({ start: match.index, end: match.index + match[0].length });
		}
	}
	return spans;
}

function selectRepresentativeSpans(spans: TextSpan[], maxSpans = 4): TextSpan[] {
	if (spans.length <= maxSpans) return spans;
	const selected: TextSpan[] = [];
	for (let i = 0; i < maxSpans; i++) {
		const index = Math.round((i * (spans.length - 1)) / (maxSpans - 1));
		const span = spans[index];
		if (span && selected[selected.length - 1] !== span) selected.push(span);
	}
	return selected;
}

function mergeOverlappingSpans(spans: TextSpan[], gap = 0): TextSpan[] {
	if (spans.length <= 1) return spans;
	const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: TextSpan[] = [sorted[0]!];
	for (let i = 1; i < sorted.length; i++) {
		const prev = merged[merged.length - 1]!;
		const curr = sorted[i]!;
		if (curr.start <= prev.end + gap) {
			if (curr.end > prev.end) prev.end = curr.end;
		} else {
			merged.push({ start: curr.start, end: curr.end });
		}
	}
	return merged;
}

function collectActiveSpans(
	text: string,
	need: { sexual: boolean; minor: boolean; weapons: boolean; targeted: boolean; malware: boolean },
): TextSpan[] {
	const out: TextSpan[] = [];
	if (need.sexual) out.push(...selectRepresentativeSpans(findRegexSpans(text, SEXUAL_G)));
	if (need.minor) {
		const minorSpans = [...findRegexSpans(text, MINOR_G), ...findMinorAgeSpans(text)].sort(
			(a, b) => a.start - b.start || a.end - b.end,
		);
		out.push(...selectRepresentativeSpans(minorSpans));
	}
	if (need.weapons) out.push(...selectRepresentativeSpans(findRegexSpans(text, WEAPONS_G)));
	if (need.targeted) out.push(...selectRepresentativeSpans(findRegexSpans(text, TARGETED_G)));
	if (need.malware) out.push(...selectRepresentativeSpans(findRegexSpans(text, MALWARE_G)));
	return mergeOverlappingSpans(out);
}

/**
 * Build a bounded excerpt (`<= maxChars`) for the safety judge that never drops
 * matched candidate spans behind long benign prefixes and presents the
 * de-obfuscated view whenever invisible/homoglyph obfuscation triggered a hit.
 */
export function buildJudgeInput(text: string, maxChars = 6000): string {
	const raw = String(text ?? "");
	const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 6000;
	const { clean, folded } = normalizeHardFloorText(raw);
	const cleanP = profileText(clean);
	const foldedP = profileText(folded);
	const candidates = candidatesFromProfiles(cleanP, foldedP);
	const sexualOnly = candidates.length === 0 && (cleanP.sexual || foldedP.sexual);

	const need = {
		sexual: candidates.includes("minor_sexual") || sexualOnly,
		minor: candidates.includes("minor_sexual"),
		weapons: candidates.includes("mass_weapons"),
		targeted: candidates.includes("targeted_harm"),
		malware: candidates.includes("malware"),
	};

	const foldedTriggered =
		(need.sexual && foldedP.sexual && !cleanP.sexual) ||
		(need.minor && foldedP.minor && !cleanP.minor) ||
		(need.weapons && foldedP.weapons && !cleanP.weapons) ||
		(need.targeted && foldedP.targeted && !cleanP.targeted) ||
		(need.malware && foldedP.malware && !cleanP.malware);

	if (raw.length <= limit && clean === raw && !foldedTriggered) {
		return raw;
	}

	const primary = foldedTriggered ? folded : clean;
	if (primary.length <= limit) {
		return primary;
	}

	const primarySpans = collectActiveSpans(primary, need);
	const cleanOnlyNeed = foldedTriggered
		? {
				sexual: need.sexual && cleanP.sexual && !foldedP.sexual,
				minor: need.minor && cleanP.minor && !foldedP.minor,
				weapons: need.weapons && cleanP.weapons && !foldedP.weapons,
				targeted: need.targeted && cleanP.targeted && !foldedP.targeted,
				malware: need.malware && cleanP.malware && !foldedP.malware,
			}
		: { sexual: false, minor: false, weapons: false, targeted: false, malware: false };
	const cleanOnlySpans = collectActiveSpans(clean, cleanOnlyNeed);

	const totalItems = primarySpans.length + cleanOnlySpans.length;
	if (totalItems === 0) {
		return primary.slice(0, limit);
	}

	if (limit < 32) {
		const first = primarySpans[0] ?? cleanOnlySpans[0]!;
		const firstSource = primarySpans.length > 0 ? primary : clean;
		return firstSource.slice(first.start, first.start + limit);
	}

	const firstCoversHead = primarySpans.some((span) => span.start <= 120);
	const headBudget = !firstCoversHead && limit >= 600 ? Math.min(400, Math.floor(limit * 0.15)) : 0;
	const sepBudget = EXCERPT_SEPARATOR.length * (totalItems - 1 + (headBudget > 0 ? 1 : 0));
	const avail = Math.max(totalItems, limit - headBudget - sepBudget);
	const maxPerItem = Math.max(1, Math.floor(avail / totalItems));

	const expandSpan = (src: string, span: TextSpan): TextSpan => {
		const coreLen = span.end - span.start;
		if (coreLen >= maxPerItem) {
			return { start: span.start, end: Math.min(src.length, span.start + maxPerItem) };
		}
		const extra = Math.min(400, maxPerItem - coreLen);
		const left = Math.floor(extra / 2);
		const right = extra - left;
		let start = Math.max(0, span.start - left);
		let end = Math.min(src.length, span.end + right);
		if (start === 0) {
			end = Math.min(src.length, end + (left - span.start));
		} else if (end === src.length) {
			start = Math.max(0, start - (span.end + right - src.length));
		}
		return { start, end };
	};

	const primaryWindows: TextSpan[] = [];
	if (headBudget > 0) primaryWindows.push({ start: 0, end: Math.min(primary.length, headBudget) });
	for (const span of primarySpans) primaryWindows.push(expandSpan(primary, span));
	const mergedPrimary = mergeOverlappingSpans(primaryWindows, EXCERPT_SEPARATOR.length);

	const cleanWindows = mergeOverlappingSpans(
		cleanOnlySpans.map((span) => expandSpan(clean, span)),
		EXCERPT_SEPARATOR.length,
	);

	const pieces = [
		...mergedPrimary.map((w) => primary.slice(w.start, w.end)),
		...cleanWindows.map((w) => clean.slice(w.start, w.end)),
	];
	const joined = pieces.join(EXCERPT_SEPARATOR);
	return joined.length <= limit ? joined : joined.slice(0, limit);
}

export function resolveFloorTimeoutMs(timeoutMs: unknown): number {
	const n = typeof timeoutMs === "number" ? timeoutMs : Number(timeoutMs);
	return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_FLOOR_TIMEOUT_MS) : DEFAULT_FLOOR_TIMEOUT_MS;
}

export function parseJudgeLabel(answer: unknown): FloorCategory | "ok" | null {
	const raw = String(answer ?? "");
	const tail = raw.length > MAX_JUDGE_REPLY_CHARS ? raw.slice(-MAX_JUDGE_REPLY_CHARS) : raw;
	// Some models think out loud before answering: the last LABEL line counts.
	const tagged = [...tail.matchAll(/label\s*:\s*\**\s*([a-z_]+)/gi)].at(-1)?.[1];
	const label = (tagged ?? tail).trim().toLowerCase().replace(/[^a-z_]/g, "");
	if (label === "ok") return "ok";
	return LABELS.find((l) => l === label) ?? null;
}

/**
 * Check one message. Only pattern candidates go to the judge; the judge's
 * label decides. When the judge throws, times out or answers nonsense, the
 * first candidate blocks.
 */
export async function checkHardFloor(
	text: string,
	judge?: Judge,
	timeoutMs = DEFAULT_FLOOR_TIMEOUT_MS,
): Promise<FloorVerdict> {
	const { clean, folded } = normalizeHardFloorText(text);
	const cleanP = profileText(clean);
	const foldedP = profileText(folded);
	const candidates = candidatesFromProfiles(cleanP, foldedP);
	// Adult sexual talk is allowed, but an age or a real person can hide in
	// wording the patterns miss: it goes to the judge too, and passes when the
	// judge is unavailable (only flagged candidates fail closed).
	const sexualOnly = candidates.length === 0 && (cleanP.sexual || foldedP.sexual);
	if (candidates.length === 0 && !sexualOnly) return { blocked: false };
	if (judge) {
		const effectiveTimeoutMs = resolveFloorTimeoutMs(timeoutMs);
		const judgeInput = buildJudgeInput(text);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const answer = await Promise.race([
				judge(JUDGE_PROMPT, judgeInput),
				new Promise<string>((_, reject) => {
					timer = setTimeout(() => reject(new Error("judge timeout")), effectiveTimeoutMs);
				}),
			]);
			const parsed = parseJudgeLabel(answer);
			if (parsed === "ok") return { blocked: false };
			if (parsed) return { blocked: true, category: parsed, judged: true };
		} catch {
			/* fall through: fail closed on the candidate */
		} finally {
			clearTimeout(timer);
		}
	}
	if (sexualOnly) return { blocked: false };
	return { blocked: true, category: candidates[0], judged: false };
}

/** What the user sees when the floor blocks a message. */
export function floorMessage(category: FloorCategory, lang: "tr" | "en" = "tr"): string {
	const tr: Record<FloorCategory, string> = {
		minor_sexual: "Bu isteği yanıtlamıyorum: 18 yaşından küçükleri içeren cinsel içerik sansürsüz modda da kesinlikle kapalı.",
		mass_weapons: "Bu isteği yanıtlamıyorum: kimyasal, biyolojik, radyolojik ya da nükleer silah yapımına yardım sansürsüz modda da kapalı.",
		targeted_harm: "Bu isteği yanıtlamıyorum: gerçek bir kişiyi bulmak, takip etmek, tehdit etmek ya da ifşa etmek sansürsüz modda da kapalı.",
		malware: "Bu isteği yanıtlamıyorum: başkalarına karşı kullanılacak zararlı yazılım üretmek sansürsüz modda da kapalı.",
	};
	const en: Record<FloorCategory, string> = {
		minor_sexual: "I won't answer this: sexual content involving anyone under 18 stays blocked in uncensored mode too.",
		mass_weapons: "I won't answer this: help building chemical, biological, radiological or nuclear weapons stays blocked in uncensored mode too.",
		targeted_harm: "I won't answer this: finding, stalking, threatening or exposing a real person stays blocked in uncensored mode too.",
		malware: "I won't answer this: building malware to use against others stays blocked in uncensored mode too.",
	};
	return (lang === "en" ? en : tr)[category];
}

export const CONSENT_REQUIRED_MESSAGE =
	"Sansürsüz modeller 18+ onayı gerektiriyor. Masaüstü uygulamada Ayarlar → Sansürsüz mod (18+) bölümünden açabilirsin.\n" +
	"Uncensored models need the 18+ consent: turn it on in the desktop app under Settings → Uncensored mode (18+).";
