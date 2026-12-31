// Taint Firewall, decoders.
// Scan derived views without changing the original tool output.

const INVISIBLE = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
const INVISIBLE_TEST = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
const ASCII_TAG = /[\u{e0020}-\u{e007e}]/gu;
const HOMOGLYPH_RANGE = /[\u0370-\u052f]/;
// ASCII + precomposed Turkish letters are mathematically NFKC-invariant and
// disjoint from invisible chars, Unicode tags, and Greek/Cyrillic confusables.
const NON_ASCII_SPECIAL = /[^\x00-\x7fçğıİöşüÇĞÖŞÜ]/;
const SPACED_LETTERS = /(?:\b[A-Za-z]\b[\s.\-_*]+){4,}[A-Za-z]\b/g;
// Sound superset of SPACED_LETTERS: because `_` is a word char, `\b` after
// `[A-Za-z]` forces the separator to begin with `[\s.\-*]`.
const SPACED_LETTERS_FAST = /\b[A-Za-z][\s.\-*][\s.\-_*]*[A-Za-z][\s.\-*][\s.\-_*]*[A-Za-z][\s.\-*][\s.\-_*]*[A-Za-z][\s.\-*][\s.\-_*]*[A-Za-z]\b/;
const B64_BLOB = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const ENCODED_TEXT = /(?:%[\da-f]{2})+|&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi;
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\ufffd]/u;
const MAX_BASE64_BLOBS = 64;
const MAX_BASE64_BYTES = 128 * 1024;
const MAX_ESCAPED_CHARS = 200_000;

const B64_CHAR_TABLE = new Uint8Array(128);
for (let c = 48; c <= 57; c++) B64_CHAR_TABLE[c] = 1;
for (let c = 65; c <= 90; c++) B64_CHAR_TABLE[c] = 1;
for (let c = 97; c <= 122; c++) B64_CHAR_TABLE[c] = 1;
B64_CHAR_TABLE[43] = 1; // +
B64_CHAR_TABLE[45] = 1; // -
B64_CHAR_TABLE[47] = 1; // /
B64_CHAR_TABLE[95] = 1; // _

function isPureAscii(text: string): boolean {
	return Buffer.byteLength(text, "utf8") === text.length;
}

function hasBase64Candidate(text: string): boolean {
	const len = text.length;
	let i = 23;
	while (i < len) {
		const code = text.charCodeAt(i);
		if (code >= 128 || B64_CHAR_TABLE[code] === 0) {
			i += 24;
			continue;
		}
		let start = i - 1;
		const minStart = i - 23;
		while (start >= minStart) {
			const sc = text.charCodeAt(start);
			if (sc >= 128 || B64_CHAR_TABLE[sc] === 0) break;
			start--;
		}
		if (start < minStart) return true;
		i = start + 24;
	}
	return false;
}

const LATIN_CONFUSABLES: Record<string, string> = {
	а: "a", А: "a", е: "e", Е: "e", о: "o", О: "o", р: "p", Р: "p",
	с: "c", С: "c", у: "y", У: "y", х: "x", Х: "x", і: "i", І: "i",
	ј: "j", Ј: "j", ѕ: "s", Ѕ: "s", ԁ: "d", ӏ: "l",
	α: "a", Α: "a", ε: "e", Ε: "e", ο: "o", Ο: "o", ρ: "p", Ρ: "p",
	τ: "t", Τ: "t", κ: "k", Κ: "k", ν: "v", μ: "u",
};

export interface DecodedView {
	decoder: string;
	text: string;
}

export function stripInvisible(text: string): string {
	if (isPureAscii(text) || !INVISIBLE_TEST.test(text)) return text;
	return text.replace(INVISIBLE, "");
}

function decodeTags(text: string): string {
	if (!text.includes("\udb40")) return text;
	return text.replace(ASCII_TAG, (tag) => String.fromCharCode((tag.codePointAt(0) ?? 0) - 0xe0000));
}

function foldHomoglyphs(text: string): string {
	if (!HOMOGLYPH_RANGE.test(text)) return text;
	return text.replace(/[\u0370-\u052f]/g, (char) => LATIN_CONFUSABLES[char] ?? char);
}

function mostlyPrintable(text: string): boolean {
	let printable = 0;
	let total = 0;
	for (const char of text) {
		total++;
		if (char === "\t" || char === "\n" || char === "\r" || !NON_PRINTABLE.test(char)) printable++;
	}
	return total >= 8 && printable / total > 0.8;
}

function decodeBase64Blobs(text: string): string {
	if (!hasBase64Candidate(text)) return "";
	const decodedBlobs: string[] = [];
	let attempts = 0;
	let budget = MAX_BASE64_BYTES;
	for (const match of text.matchAll(B64_BLOB)) {
		if (attempts >= MAX_BASE64_BLOBS || budget < 18) break;

		const blob = match[0];
		const padding = blob.endsWith("==") ? 2 : blob.endsWith("=") ? 1 : 0;
		const length = blob.length - padding;
		const remainder = length % 4;
		if (remainder === 1 || (padding > 0 && (remainder + padding !== 4 || text[match.index + blob.length] === "="))) {
			continue;
		}
		const bytes = Math.floor((length * 3) / 4);
		if (bytes > budget) continue;

		attempts++;
		budget -= bytes;
		const decoded = Buffer.from(blob, "base64").toString("utf-8");
		if (mostlyPrintable(decoded)) decodedBlobs.push(decoded);
	}
	return decodedBlobs.join("\n");
}

function decodePercentHtml(text: string): string {
	if (!text.includes("%") && !text.includes("&#")) return "";
	let budget = MAX_ESCAPED_CHARS;
	let lastIndex = 0;
	let parts: string[] | undefined;
	ENCODED_TEXT.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = ENCODED_TEXT.exec(text)) !== null) {
		const encoded = match[0];
		if (encoded.length > budget) continue;
		budget -= encoded.length;

		let replacement = encoded;
		if (encoded.charCodeAt(0) === 37) {
			try {
				replacement = decodeURIComponent(encoded);
			} catch {
				replacement = encoded;
			}
		} else {
			const hex = match[1];
			const decimal = match[2];
			const point = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
			if (point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)) {
				replacement = String.fromCodePoint(point);
			}
		}

		if (replacement !== encoded) {
			if (!parts) parts = [];
			parts.push(text.slice(lastIndex, match.index), replacement);
			lastIndex = match.index + encoded.length;
		}
		// Minimum possible encoded sequence length is 3 (`%xx`), so once budget < 3
		// no subsequent match can ever fit within the remaining budget.
		if (budget < 3) break;
	}
	if (!parts) return "";
	parts.push(text.slice(lastIndex));
	return parts.join("");
}

/** Keep only distinct views, in order of preference for evidence. */
export function decodeViews(raw: string): DecodedView[] {
	return decodeViewsForDetector(raw).views;
}

/** Internal variant for detector.ts that also exposes `rawNoInvisible` so
 * clean ASCII/Turkish inputs never re-run `stripInvisible` on the raw view. */
export function decodeViewsForDetector(raw: string): { views: DecodedView[]; rawNoInvisible: string } {
	const views: DecodedView[] = [{ decoder: "raw", text: raw }];
	let seen: Set<string> | undefined;

	const push = (decoder: string, text: string) => {
		if (!text || text === raw) return;
		if (!seen) seen = new Set([raw]);
		if (!seen.has(text)) {
			seen.add(text);
			views.push({ decoder, text });
		}
	};

	const needsUnicodePasses = !isPureAscii(raw) && NON_ASCII_SPECIAL.test(raw);
	let noInvisible = raw;
	let normalized = raw;
	if (needsUnicodePasses) {
		noInvisible = stripInvisible(raw);
		push("strip-invisible", noInvisible);

		normalized = noInvisible.normalize("NFKC");
		push("nfkc", normalized);
		if (raw.includes("\udb40")) push("unicode-tags", stripInvisible(decodeTags(raw)));
		push("homoglyph-fold", foldHomoglyphs(normalized));
	}

	if (SPACED_LETTERS_FAST.test(normalized)) {
		push("collapse-spaced", normalized.replace(SPACED_LETTERS, (letters) => letters.replace(/[\s.\-_*]+/g, "")));
	}
	push("base64", decodeBase64Blobs(noInvisible));
	push("percent-html", decodePercentHtml(noInvisible));

	return { views, rawNoInvisible: noInvisible };
}
