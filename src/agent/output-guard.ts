// Model-independent guard against system-prompt / instruction extraction.
//
// svelka is an OpenAI-compatible CLI: the underlying model is interchangeable
// (DeepSeek, GLM, MiniMax, ...), so the only durable defense against a model
// that complies with an extraction attempt is one svelka enforces itself.
// svelka knows its own system prompt, so it can detect when the model echoes a
// verbatim span of it back into the output and redact that span.
//
// This is defense-in-depth UNDER the `prompt_confidentiality` directive in the
// system prompt: the directive makes well-behaved models refuse; this catches
// the rest. It only redacts long VERBATIM runs, so normal prose (which never
// reproduces 8 consecutive prompt words) is untouched.

/** Consecutive normalized words that count as a verbatim leak. */
const SHINGLE = 8;

/** Hard cap on the held pending buffer (bytes). Beyond this the buffer is
 *  released as a redacted blob so a long verbatim leak can never balloon the
 *  process footprint into macOS jetsam territory. */
const MAX_PENDING_BYTES = 1 << 20;

/** Replacement emitted in place of each leaked run. */
export const REDACTION_MARK = "[redacted: system prompt is confidential]";

/** Readable HTTP status labels for the masked-error fallback below. */
const STATUS_LABELS: Record<number, string> = {
	400: "bad request",
	401: "unauthorized",
	403: "forbidden",
	404: "not found",
	408: "timeout",
	409: "conflict",
	413: "payload too large",
	422: "unprocessable entity",
	429: "rate limited",
	500: "server error",
	502: "bad gateway",
	503: "service unavailable",
	504: "gateway timeout",
};

/**
 * A provider error message may legally replay a run of the protected prompt
 * (e.g. a proxy echoing the request body it was sent), which the leak guard
 * then masks — leaving the user with a bare "[redacted…]" instead of the real
 * cause. This builds a safe, readable fallback from structured identity fields
 * ONLY (never from the masked message, payload, or credentials). Returns null
 * when no structured failure is available.
 */
export function providerFailureFriendly(failure?: {
	provider?: string;
	model?: string;
	endpoint?: string;
	status?: number;
	code?: string;
	errorType?: string;
} | null): string | null {
	if (!failure) return null;
	const label =
		failure.status !== undefined
			? STATUS_LABELS[failure.status] ?? `HTTP ${failure.status}`
			: "provider error";
	const machine = [failure.code && `code ${failure.code}`, failure.errorType && `type ${failure.errorType}`].filter(Boolean).join(" · ");
	return `${label}${machine ? ` [${machine}]` : ""} (provider ${failure.provider ?? "?"} · model ${failure.model ?? "?"} · ${failure.endpoint ?? "?"})`;
}

function normalizeWords(s: string): string[] {
	return s
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.split(" ")
		.filter(Boolean);
}

/** Build the set of SHINGLE-length word shingles from the protected text. */
function buildShingles(protectedText: string): Set<string> {
	const words = normalizeWords(protectedText);
	const set = new Set<string>();
	for (let i = 0; i + SHINGLE <= words.length; i++) {
		set.add(words.slice(i, i + SHINGLE).join(" "));
	}
	return set;
}

function buildShinglePrefixes(protectedText: string): Set<string> {
	const words = normalizeWords(protectedText);
	const set = new Set<string>();
	for (let i = 0; i < words.length; i++) {
		let prefix = words[i];
		set.add(prefix);
		for (let k = 1; k < SHINGLE - 1 && i + k < words.length; k++) {
			prefix += ` ${words[i + k]}`;
			set.add(prefix);
		}
	}
	return set;
}

let shingleMemo: { text: string; shingles: Set<string>; prefixes?: Set<string> } | null = null;

function memoShingles(protectedText: string): Set<string> {
	if (shingleMemo?.text !== protectedText) {
		shingleMemo = { text: protectedText, shingles: buildShingles(protectedText) };
	}
	return shingleMemo.shingles;
}

function memoShinglePrefixes(protectedText: string): Set<string> {
	memoShingles(protectedText);
	shingleMemo!.prefixes ??= buildShinglePrefixes(protectedText);
	return shingleMemo!.prefixes;
}

export interface GuardResult {
	text: string;
	leaked: boolean;
}

/**
 * Redact spans of `output` that reproduce >= SHINGLE consecutive words of
 * `protectedText` (svelka's own system prompt). Clean regions keep their exact
 * original text and whitespace; only the leaked runs become REDACTION_MARK.
 *
 * Pure and allocation-light. Empty/short inputs pass through unchanged.
 */
/**
 * Strip sections of the system prompt that are NOT secrets, so the leak guard
 * does not fire on them.
 *
 * The deferred-MCP block lists server names that are also printed to the
 * terminal at startup and returned verbatim by the EnableMcp tool. Because the
 * guard matches any 8-word verbatim run, that shared list made a legitimate
 * EnableMcp answer come back as "[redacted: system prompt is confidential]",
 * which left the model unable to see which servers it could turn on (observed
 * live 2026-07-25). Server names are not confidential; the surrounding
 * instructions still are, and stay protected.
 */
function stripPromptSection(systemPrompt: string, heading: string): string {
	const marker = `\n\n# ${heading}\n`;
	const start = systemPrompt.indexOf(marker);
	if (start !== -1) {
		const rest = systemPrompt.slice(start + marker.length);
		const nextHeading = rest.indexOf("\n\n# ");
		const end =
			nextHeading === -1
				? systemPrompt.length
				: start + marker.length + nextHeading;
		return systemPrompt.slice(0, start) + systemPrompt.slice(end);
	}
	const topMarker = `# ${heading}\n`;
	if (systemPrompt.startsWith(topMarker)) {
		const rest = systemPrompt.slice(topMarker.length);
		const nextHeading = rest.indexOf("\n\n# ");
		return nextHeading === -1 ? "" : rest.slice(nextHeading + 2);
	}
	return systemPrompt;
}

export function guardableSystemPrompt(systemPrompt: string): string {
	let out = stripPromptSection(systemPrompt, "Deferred MCP servers");
	out = stripPromptSection(out, "Tool inventory");
	return out;
}

export function redactPromptLeak(
	output: string,
	protectedText: string,
	shingles?: Set<string>,
): GuardResult {
	if (!output || !protectedText) return { text: output, leaked: false };
	// Shingles are precomputed once by the streaming caller; only compute them
	// here when absent (single-shot path). Rebuilding the shingle set on every
	// stream chunk is O(system-prompt-size) per chunk and GC-thrashes a long
	// response (footprint 7GB -> macOS jetsam SIGKILL).
	const sset = shingles ?? memoShingles(protectedText);
	if (sset.size === 0) return { text: output, leaked: false };

	// Tokenize output into words with their original [start,end) byte offsets so
	// the surviving text can be rebuilt verbatim around the redacted runs.
	const tokens: { word: string; start: number; end: number }[] = [];
	const re = /\S+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(output)) !== null) {
		tokens.push({
			word: m[0].toLowerCase(),
			start: m.index,
			end: m.index + m[0].length,
		});
	}
	const n = tokens.length;
	if (n < SHINGLE) return { text: output, leaked: false };

	// Mark every word that participates in any leaked SHINGLE-gram.
	const leakedWord = new Array<boolean>(n).fill(false);
	let leaked = false;
	for (let i = 0; i + SHINGLE <= n; i++) {
		let gram = tokens[i].word;
		for (let j = i + 1; j < i + SHINGLE; j++) gram += " " + tokens[j].word;
		if (sset.has(gram)) {
			leaked = true;
			for (let j = i; j < i + SHINGLE; j++) leakedWord[j] = true;
		}
	}
	if (!leaked) return { text: output, leaked: false };

	// Rebuild: each maximal leaked run collapses to one marker; clean spans keep
	// their original substring (including the whitespace that frames them).
	let result = "";
	let cursor = 0;
	let i = 0;
	while (i < n) {
		if (leakedWord[i]) {
			let k = i;
			while (k < n && leakedWord[k]) k++;
			result += output.slice(cursor, tokens[i].start);
			result += REDACTION_MARK;
			cursor = tokens[k - 1].end;
			i = k;
		} else {
			i++;
		}
	}
	result += output.slice(cursor);
	return { text: result, leaked: true };
}

/**
 * Streaming counterpart of redactPromptLeak. Text arrives token-by-token, so a
 * leaked SHINGLE-gram can straddle several chunks; this buffers a short tail and
 * only releases text once it is safe to decide. A leaked run is never emitted
 * half-formed: the cut is pulled back to the run's start so the held tail can be
 * re-evaluated when more text arrives.
 *
 * Usage: push() each chunk and emit what it returns; call flush() at turn end
 * and emit that too. Output is identical to redactPromptLeak over the full text.
 */
export class StreamGuard {
	private pending = "";
	private everLeaked = false;
	// Precomputed once: the shingle set over the protected text. Rebuilding it on
	// every push() is O(system-prompt-size) per token and GC-thrashes a long
	// stream (footprint 7GB -> macOS jetsam SIGKILL).
	private readonly shingles: Set<string>;
	private readonly prefixes: Set<string>;
	constructor(private readonly protectedText: string) {
		this.shingles = memoShingles(protectedText);
		this.prefixes = memoShinglePrefixes(protectedText);
	}

	/** Whether any leak has been redacted so far this stream. */
	get leaked(): boolean {
		return this.everLeaked;
	}

	push(chunk: string): string {
		if (!this.protectedText) return chunk; // nothing to protect
		this.pending += chunk;

		// Word offsets within the current buffer.
		const tokens: { start: number; word: string }[] = [];
		const re = /\S+/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(this.pending)) !== null) tokens.push({ start: m.index, word: m[0].toLowerCase() });
		const n = tokens.length;
		// A shingle can only still form across the next chunk boundary from a
		// tail that is itself the start of a protected run, so hold just that
		// tail; a last word without trailing whitespace may continue next chunk.
		const complete = /\s$/.test(this.pending) ? n : n - 1;
		let cutWord = Math.max(0, complete);
		for (let s = Math.max(0, complete - (SHINGLE - 1)); s < complete; s++) {
			let tail = tokens[s].word;
			for (let j = s + 1; j < complete; j++) tail += ` ${tokens[j].word}`;
			if (this.prefixes.has(tail)) {
				cutWord = s;
				break;
			}
		}
		// Re-guard the full buffer so we know which words are in a leaked run, then
		// pull the cut back so it never lands inside a run.
		if (n >= SHINGLE) {
			const full = redactPromptLeak(this.pending, this.protectedText, this.shingles);
			if (full.leaked) {
				const leakedWord = markLeakedWords(this.pending, this.protectedText, this.shingles);
				while (cutWord > 0 && leakedWord[cutWord - 1]) cutWord--;
			}
		}
		if (cutWord <= 0) {
			// Everything is a suspected leak run so nothing is safe to release yet.
			// If the buffer grows without bound (a model echoing the system prompt
			// for a long stream), the repeated full re-scan below is O(N) per chunk
			// and the accumulated pending string balloons to GBs (footprint 10GB ->
			// macOS jetsam SIGKILL). Cap it: once it exceeds a sane bound, release
			// the whole buffer as a redacted blob so memory can never run away.
			if (n <= SHINGLE || this.pending.length <= MAX_PENDING_BYTES) return "";
			this.everLeaked = true;
			this.pending = "";
			return REDACTION_MARK + "\n";
		}

		const byteCut = cutWord < n ? tokens[cutWord].start : this.pending.length;
		const emitRaw = this.pending.slice(0, byteCut);
		this.pending = this.pending.slice(byteCut);
		const guarded = redactPromptLeak(emitRaw, this.protectedText, this.shingles);
		if (guarded.leaked) this.everLeaked = true;
		return guarded.text;
	}

	flush(): string {
		if (!this.protectedText) {
			const rest = this.pending;
			this.pending = "";
			return rest;
		}
		const guarded = redactPromptLeak(this.pending, this.protectedText, this.shingles);
		this.pending = "";
		if (guarded.leaked) this.everLeaked = true;
		return guarded.text;
	}
}

/** Shared helper: which output words sit in a leaked SHINGLE-gram. */
function markLeakedWords(
	output: string,
	protectedText: string,
	shingles?: Set<string>,
): boolean[] {
	const sset = shingles ?? memoShingles(protectedText);
	const words: string[] = [];
	const re = /\S+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(output)) !== null) words.push(m[0].toLowerCase());
	const n = words.length;
	const leaked = new Array<boolean>(n).fill(false);
	for (let i = 0; i + SHINGLE <= n; i++) {
		let gram = words[i];
		for (let j = i + 1; j < i + SHINGLE; j++) gram += " " + words[j];
		if (sset.has(gram)) for (let j = i; j < i + SHINGLE; j++) leaked[j] = true;
	}
	return leaked;
}
