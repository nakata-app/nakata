// Taint Firewall, decoders.
// Scan derived views without changing the original tool output.

const INVISIBLE = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
const ASCII_TAG = /[\u{e0020}-\u{e007e}]/gu;
const SPACED_LETTERS = /(?:\b[A-Za-z]\b[\s.\-_*]+){4,}[A-Za-z]\b/g;
const B64_BLOB = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const ENCODED_TEXT = /(?:%[\da-f]{2})+|&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi;
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\ufffd]/u;
const MAX_BASE64_BLOBS = 64;
const MAX_BASE64_BYTES = 128 * 1024;
const MAX_ESCAPED_CHARS = 200_000;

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
	return text.replace(INVISIBLE, "");
}

function decodeTags(text: string): string {
	return text.replace(ASCII_TAG, (tag) => String.fromCharCode((tag.codePointAt(0) ?? 0) - 0xe0000));
}

function foldHomoglyphs(text: string): string {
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
	let budget = MAX_ESCAPED_CHARS;
	return text.replace(ENCODED_TEXT, (encoded, hex: string | undefined, decimal: string | undefined) => {
		if (encoded.length > budget) return encoded;
		budget -= encoded.length;

		if (encoded.startsWith("%")) {
			try {
				return decodeURIComponent(encoded);
			} catch {
				return encoded;
			}
		}

		const point = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
		if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return encoded;
		return String.fromCodePoint(point);
	});
}

/** Keep only distinct views, in order of preference for evidence. */
export function decodeViews(raw: string): DecodedView[] {
	const views: DecodedView[] = [{ decoder: "raw", text: raw }];
	const seen = new Set([raw]);

	const push = (decoder: string, text: string) => {
		if (text && !seen.has(text)) {
			seen.add(text);
			views.push({ decoder, text });
		}
	};

	const noInvisible = stripInvisible(raw);
	push("strip-invisible", noInvisible);

	const normalized = noInvisible.normalize("NFKC");
	push("nfkc", normalized);
	push("unicode-tags", stripInvisible(decodeTags(raw)));
	push("homoglyph-fold", foldHomoglyphs(normalized));
	push("collapse-spaced", normalized.replace(SPACED_LETTERS, (letters) => letters.replace(/[\s.\-_*]+/g, "")));
	push("base64", decodeBase64Blobs(noInvisible));
	push("percent-html", decodePercentHtml(noInvisible));

	return views;
}
