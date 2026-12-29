// Terminal syntax highlighter for fenced code blocks.
//
// Drives highlight.js and maps each hljs scope span to a terminal formatter,
// producing a dark.json syntax* palette. The parser here is a clean
// reimplementation of the MIT-licensed highlight.js wrapper approach.
//
// Only used for markdown fenced code and tool code previews — never touches
// Bands, Queue, clock, input or navigation.

import hljs from "./hljs-core.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>> & {
	default?: HighlightFormatter;
};

const SPAN_CLOSE = "</span>";
const HIGHLIGHT_CLASS_PREFIX = "hljs-";

// --- HTML entity decoding (upstream utils/html.ts) --------------------------
function decodeCodePoint(codePoint: number): string | undefined {
	if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return undefined;
	return String.fromCodePoint(codePoint);
}

function decodeHtmlEntity(entity: string): string | undefined {
	switch (entity) {
		case "amp":
			return "&";
		case "lt":
			return "<";
		case "gt":
			return ">";
		case "quot":
			return '"';
		case "apos":
			return "'";
	}
	if (entity.startsWith("#x") || entity.startsWith("#X")) return decodeCodePoint(Number.parseInt(entity.slice(2), 16));
	if (entity.startsWith("#")) return decodeCodePoint(Number.parseInt(entity.slice(1), 10));
	return undefined;
}

function decodeHtmlEntityAt(html: string, index: number): { text: string; length: number } | undefined {
	const semicolonIndex = html.indexOf(";", index + 1);
	if (semicolonIndex === -1 || semicolonIndex - index > 16) return undefined;
	const decoded = decodeHtmlEntity(html.slice(index + 1, semicolonIndex));
	if (decoded === undefined) return undefined;
	return { text: decoded, length: semicolonIndex - index + 1 };
}

// --- scope resolution (upstream) --------------------------------------------
function getScopeFromSpanTag(tag: string): string | undefined {
	const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const classValue = match?.[1] ?? match?.[2];
	if (!classValue) return undefined;
	for (const className of classValue.split(/\s+/)) {
		if (className.startsWith(HIGHLIGHT_CLASS_PREFIX)) return className.slice(HIGHLIGHT_CLASS_PREFIX.length);
	}
	return undefined;
}

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	const exact = theme[scope];
	if (exact) return exact;
	const dot = scope.indexOf(".");
	if (dot !== -1) {
		const f = theme[scope.slice(0, dot)];
		if (f) return f;
	}
	const dash = scope.indexOf("-");
	if (dash !== -1) {
		const f = theme[scope.slice(0, dash)];
		if (f) return f;
	}
	return undefined;
}

function getActiveFormatter(
	scopes: Array<string | undefined>,
	theme: HighlightTheme,
): HighlightFormatter | undefined {
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i];
		if (!scope) continue;
		const f = getScopeFormatter(scope, theme);
		if (f) return f;
	}
	return theme.default;
}

function isSpanOpenTagStart(html: string, index: number): boolean {
	if (!html.startsWith("<span", index)) return false;
	const n = html[index + "<span".length];
	return n === ">" || n === " " || n === "\t" || n === "\n" || n === "\r";
}

/** Walk hljs HTML output, mapping each <span class="hljs-scope"> run to its
 *  theme formatter (upstream renderHighlightedHtml, verbatim behaviour). */
export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	let output = "";
	let textBuffer = "";
	const scopes: Array<string | undefined> = [];
	const flushText = () => {
		if (!textBuffer) return;
		const formatter = getActiveFormatter(scopes, theme);
		output += formatter ? formatter(textBuffer) : textBuffer;
		textBuffer = "";
	};
	let index = 0;
	while (index < html.length) {
		if (isSpanOpenTagStart(html, index)) {
			const tagEnd = html.indexOf(">", index + 5);
			if (tagEnd !== -1) {
				flushText();
				scopes.push(getScopeFromSpanTag(html.slice(index, tagEnd + 1)));
				index = tagEnd + 1;
				continue;
			}
		}
		if (html.startsWith(SPAN_CLOSE, index)) {
			flushText();
			if (scopes.length > 0) scopes.pop();
			index += SPAN_CLOSE.length;
			continue;
		}
		if (html[index] === "&") {
			const decoded = decodeHtmlEntityAt(html, index);
			if (decoded) {
				textBuffer += decoded.text;
				index += decoded.length;
				continue;
			}
		}
		textBuffer += html[index];
		index++;
	}
	flushText();
	return output;
}

/** Highlight `code` in `lang` and return ANSI lines (split on newline). When the
 *  language is unknown/unset, returns the code unstyled (upstream skips
 *  auto-detect to avoid mislabelling prose). Never throws. */
export function highlightToLines(code: string, lang: string | undefined, theme: HighlightTheme): string[] {
	const valid = lang && supportsLanguage(lang) ? lang : undefined;
	if (!valid) return code.split("\n");
	try {
		const html = hljs.highlight(code, { language: valid, ignoreIllegals: true }).value;
		return renderHighlightedHtml(html, theme).split("\n");
	} catch {
		return code.split("\n");
	}
}

export function supportsLanguage(name: string): boolean {
	return hljs.getLanguage(name) !== undefined;
}

/** Color shell previews without evaluating them. Aurora and Graphite opt into
 * syntax-colored shell previews; preserve every character cleanly. */
export function highlightShellCommand(command: string, theme: Theme): string {
	if (theme.name !== "aurora" && theme.name !== "graphite") {
		return `${colorToAnsi(theme.toolTarget ?? theme.question)}${command}\x1b[39m`;
	}
	const fg = (text: string, color: string | undefined) =>
		`${colorToAnsi(color ?? theme.markdown.code)}${text}\x1b[39m`;
	const tokens = command.match(/\s+|#[^\n]*|'[^']*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|&&|\|\||[;|&()<>]|(?:\\[\s\S]|[^\s'";|&()<>])+/g) ?? [];
	let expectCommand = true;
	let wordBoundary = true;
	let redirectTarget = false;
	let assignmentValue = false;
	return tokens.map((token) => {
		if (/^\s/.test(token)) {
			if (token.includes("\n")) expectCommand = true;
			wordBoundary = true;
			assignmentValue = false;
			return token;
		}
		if (token.startsWith("#") && wordBoundary) return fg(token, theme.syntaxComment);
		wordBoundary = false;
		if (/^(?:&&|\|\||[;|&()])$/.test(token)) {
			expectCommand = true;
			wordBoundary = true;
			return fg(token, theme.syntaxOperator);
		}
		if (/^[<>]$/.test(token)) {
			redirectTarget = true;
			return fg(token, theme.syntaxOperator);
		}
		const assignment = expectCommand && /^([A-Za-z_][A-Za-z0-9_]*=)(.*)$/.exec(token);
		if (assignment) {
			assignmentValue = true;
			return fg(assignment[1], theme.syntaxVariable) + fg(assignment[2], theme.syntaxString);
		}
		const color = token.startsWith("'") || token.startsWith('"')
			? theme.syntaxString
			: redirectTarget ? theme.syntaxVariable
			: expectCommand ? theme.syntaxFunction
			: token.startsWith("-") ? theme.syntaxPunctuation
			: theme.syntaxVariable;
		if (!redirectTarget && !assignmentValue) expectCommand = false;
		redirectTarget = false;
		return fg(token, color);
	}).join("");
}
