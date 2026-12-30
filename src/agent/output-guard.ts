// Model-independent guard against system-prompt / instruction extraction.
//
// svelka is an OpenAI-compatible CLI: the underlying model is interchangeable
// (DeepSeek, GLM, MiniMax, ...), so the only durable defense against a model
// that complies with an extraction attempt is one svelka enforces itself.
// svelka knows its own system prompt, so it can detect when the model echoes a
// verbatim span of it back into the output and redact that span.
//
// This is defense-in-depth for output redaction on the model stream.
// It only redacts long VERBATIM runs, so normal prose (which never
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

function isWhitespaceCode(code: number): boolean {
	if (code <= 0x7f) return code === 32 || (code >= 9 && code <= 13);
	return (
		code === 0xa0 ||
		code === 0xfeff ||
		(code >= 0x2000 &&
			(code <= 0x200a ||
				code === 0x2028 ||
				code === 0x2029 ||
				code === 0x202f ||
				code === 0x205f)) ||
		code === 0x3000 ||
		code === 0x1680
	);
}

interface ShingleFilter {
	promptWords: Set<string>;
	bloom: Uint8Array;
}

const BLOOM_MASK = 4095;

function buildShingleFilterFromWords(words: Iterable<string>): ShingleFilter {
	const promptWords = new Set<string>();
	const bloom = new Uint8Array(BLOOM_MASK + 1);
	for (const w of words) {
		if (!w) continue;
		promptWords.add(w);
		const c0 = w.charCodeAt(0);
		const c1 = w.charCodeAt(w.length - 1);
		if (c0 < 128 && c1 < 128 && !/[^\x00-\x7f]/.test(w)) {
			bloom[((c0 * 31) ^ (c1 * 7) ^ w.length) & BLOOM_MASK] = 1;
		}
	}
	return { promptWords, bloom };
}

function normalizeWords(s: string): string[] {
	return s
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.split(" ")
		.filter(Boolean);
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

let shingleMemo: {
	text: string;
	shingles: Set<string>;
	filter: ShingleFilter;
	prefixes?: Set<string>;
} | null = null;
const customFilterCache = new WeakMap<Set<string>, ShingleFilter>();

function memoShingles(protectedText: string): Set<string> {
	if (shingleMemo?.text !== protectedText) {
		const words = normalizeWords(protectedText);
		const shingles = new Set<string>();
		const activeWords: string[] = [];
		for (let i = 0; i + SHINGLE <= words.length; i++) {
			shingles.add(words.slice(i, i + SHINGLE).join(" "));
		}
		if (shingles.size > 0) {
			for (let i = 0; i < words.length; i++) activeWords.push(words[i]!);
		}
		shingleMemo = {
			text: protectedText,
			shingles,
			filter: buildShingleFilterFromWords(activeWords),
		};
	}
	return shingleMemo.shingles;
}

function filterForShingles(
	protectedText: string,
	shingles: Set<string>,
): ShingleFilter {
	if (shingleMemo?.text === protectedText && shingleMemo.shingles === shingles) {
		return shingleMemo.filter;
	}
	let cached = customFilterCache.get(shingles);
	if (!cached) {
		const words: string[] = [];
		for (const gram of shingles) {
			for (const w of gram.split(" ")) words.push(w);
		}
		cached = buildShingleFilterFromWords(words);
		customFilterCache.set(shingles, cached);
	}
	return cached;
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

/** Fast pre-check: returns false when `output` cannot contain any SHINGLE-length run of prompt words. */
function hasPossibleLeak(output: string, filter: ShingleFilter): boolean {
	const { promptWords, bloom } = filter;
	const n = output.length;
	let i = 0;
	let run = 0;
	while (i < n) {
		while (i < n && isWhitespaceCode(output.charCodeAt(i))) i++;
		if (i >= n) break;
		const start = i;
		let ascii = true;
		while (i < n) {
			const c = output.charCodeAt(i);
			if (isWhitespaceCode(c)) break;
			if (c >= 128) ascii = false;
			i++;
		}
		if (ascii) {
			let c0 = output.charCodeAt(start);
			let c1 = output.charCodeAt(i - 1);
			if (c0 >= 65 && c0 <= 90) c0 += 32;
			if (c1 >= 65 && c1 <= 90) c1 += 32;
			if (bloom[((c0 * 31) ^ (c1 * 7) ^ (i - start)) & BLOOM_MASK] === 0) {
				run = 0;
				continue;
			}
		}
		if (promptWords.has(output.slice(start, i).toLowerCase())) {
			if (++run >= SHINGLE) return true;
		} else {
			run = 0;
		}
	}
	return false;
}

function rebuildFromTokens(
	output: string,
	baseOffset: number,
	starts: readonly number[],
	ends: readonly number[],
	leakedWord: readonly boolean[],
	fromIdx: number,
	toIdx: number,
): string {
	let result = "";
	let cursor = 0;
	let i = fromIdx;
	while (i < toIdx) {
		if (leakedWord[i]) {
			let k = i;
			while (k < toIdx && leakedWord[k]) k++;
			result += output.slice(cursor, starts[i]! - baseOffset);
			result += REDACTION_MARK;
			cursor = ends[k - 1]! - baseOffset;
			i = k;
		} else {
			i++;
		}
	}
	result += output.slice(cursor);
	return result;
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

	const filter = filterForShingles(protectedText, sset);
	if (!hasPossibleLeak(output, filter)) return { text: output, leaked: false };

	// Tokenize output into words with their original [start,end) offsets so
	// the surviving text can be rebuilt verbatim around the redacted runs.
	const words: string[] = [];
	const starts: number[] = [];
	const ends: number[] = [];
	const len = output.length;
	let pos = 0;
	while (pos < len) {
		while (pos < len && isWhitespaceCode(output.charCodeAt(pos))) pos++;
		if (pos >= len) break;
		const start = pos++;
		while (pos < len && !isWhitespaceCode(output.charCodeAt(pos))) pos++;
		words.push(output.slice(start, pos).toLowerCase());
		starts.push(start);
		ends.push(pos);
	}
	const n = words.length;
	if (n < SHINGLE) return { text: output, leaked: false };

	// Mark every word that participates in any leaked SHINGLE-gram.
	const leakedWord = new Array<boolean>(n).fill(false);
	let leaked = false;
	for (let i = 0; i + SHINGLE <= n; i++) {
		let gram = words[i]!;
		for (let j = i + 1; j < i + SHINGLE; j++) gram += " " + words[j]!;
		if (sset.has(gram)) {
			leaked = true;
			for (let j = i; j < i + SHINGLE; j++) leakedWord[j] = true;
		}
	}
	if (!leaked) return { text: output, leaked: false };

	return {
		text: rebuildFromTokens(output, 0, starts, ends, leakedWord, 0, n),
		leaked: true,
	};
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
	private pendingChunks: string[] = [];
	private pendingLen = 0;
	private totalOffset = 0;
	private baseOffset = 0;
	private tokenWords: string[] = [];
	private tokenStarts: number[] = [];
	private tokenEnds: number[] = [];
	private tokenLeaked: boolean[] = [];
	private leakStart: number[] = [];
	private tokenHead = 0;
	private promptWordRun = 0;
	private lastWordInPrompt = false;
	private partialWord = "";
	private partialStart = 0;
	private everLeaked = false;
	// Precomputed once: the shingle set over the protected text. Rebuilding it on
	// every push() is O(system-prompt-size) per token and GC-thrashes a long
	// stream (footprint 7GB -> macOS jetsam SIGKILL).
	private readonly shingles: Set<string>;
	private readonly prefixes: Set<string>;
	private readonly promptWords: Set<string>;
	constructor(private readonly protectedText: string) {
		this.shingles = memoShingles(protectedText);
		this.prefixes = memoShinglePrefixes(protectedText);
		this.promptWords = filterForShingles(protectedText, this.shingles).promptWords;
	}

	/** Whether any leak has been redacted so far this stream. */
	get leaked(): boolean {
		return this.everLeaked;
	}

	private finalizeWord(word: string, start: number, end: number): void {
		const idx = this.tokenWords.length;
		const lower = word.toLowerCase();
		this.tokenWords.push(lower);
		this.tokenStarts.push(start);
		this.tokenEnds.push(end);
		this.tokenLeaked.push(false);
		this.leakStart.push(-1);
		if (this.promptWords.has(lower)) {
			this.promptWordRun++;
			this.lastWordInPrompt = true;
		} else {
			this.promptWordRun = 0;
			this.lastWordInPrompt = false;
			return;
		}
		const active = idx + 1 - this.tokenHead;
		if (this.promptWordRun >= SHINGLE && active >= SHINGLE && this.shingles.size > 0) {
			const gramStart = idx + 1 - SHINGLE;
			let gram = this.tokenWords[gramStart]!;
			for (let j = gramStart + 1; j <= idx; j++) {
				gram += ` ${this.tokenWords[j]!}`;
			}
			if (this.shingles.has(gram)) {
				const runStart =
					gramStart > this.tokenHead && this.tokenLeaked[gramStart - 1]
						? this.leakStart[gramStart - 1]!
						: gramStart;
				for (let j = gramStart; j <= idx; j++) {
					this.tokenLeaked[j] = true;
					this.leakStart[j] = runStart;
				}
			}
		}
	}

	private resetPending(): void {
		this.pendingChunks = [];
		this.pendingLen = 0;
		this.baseOffset = this.totalOffset;
		this.tokenWords = [];
		this.tokenStarts = [];
		this.tokenEnds = [];
		this.tokenLeaked = [];
		this.leakStart = [];
		this.tokenHead = 0;
		this.promptWordRun = 0;
		this.lastWordInPrompt = false;
		this.partialWord = "";
		this.partialStart = this.totalOffset;
	}

	push(chunk: string): string {
		if (!this.protectedText) return chunk; // nothing to protect
		if (!chunk) return "";

		this.pendingChunks.push(chunk);
		this.pendingLen += chunk.length;

		// Incrementally tokenize only the newly arrived chunk.
		const chunkLen = chunk.length;
		let i = 0;
		while (i < chunkLen) {
			if (isWhitespaceCode(chunk.charCodeAt(i))) {
				if (this.partialWord.length > 0) {
					this.finalizeWord(this.partialWord, this.partialStart, this.totalOffset + i);
					this.partialWord = "";
				}
				i++;
				while (i < chunkLen && isWhitespaceCode(chunk.charCodeAt(i))) i++;
			} else {
				const start = i++;
				while (i < chunkLen && !isWhitespaceCode(chunk.charCodeAt(i))) i++;
				if (this.partialWord.length === 0) {
					this.partialStart = this.totalOffset + start;
					this.partialWord = start === 0 && i === chunkLen ? chunk : chunk.slice(start, i);
				} else {
					this.partialWord += chunk.slice(start, i);
				}
			}
		}
		this.totalOffset += chunkLen;

		const complete = this.tokenWords.length - this.tokenHead;
		const n = complete + (this.partialWord.length > 0 ? 1 : 0);

		// A shingle can only still form across the next chunk boundary from a
		// tail that is itself the start of a protected run, so hold just that
		// tail; a last word without trailing whitespace may continue next chunk.
		let cutWord = complete;
		if (complete > 0 && this.lastWordInPrompt) {
			for (let s = Math.max(0, complete - (SHINGLE - 1)); s < complete; s++) {
				let tail = this.tokenWords[this.tokenHead + s]!;
				for (let j = s + 1; j < complete; j++) {
					tail += ` ${this.tokenWords[this.tokenHead + j]!}`;
				}
				if (this.prefixes.has(tail)) {
					cutWord = s;
					break;
				}
			}
		}
		// Pull the cut back so it never lands inside a leaked run (O(1) via leakStart).
		if (cutWord > 0 && this.tokenLeaked[this.tokenHead + cutWord - 1]) {
			cutWord = Math.max(0, this.leakStart[this.tokenHead + cutWord - 1]! - this.tokenHead);
		}

		if (cutWord <= 0) {
			// Everything is a suspected leak run so nothing is safe to release yet.
			// Cap the pending buffer so an extended verbatim echo cannot balloon
			// memory into macOS jetsam territory.
			if (n <= SHINGLE || this.pendingLen <= MAX_PENDING_BYTES) return "";
			this.everLeaked = true;
			this.resetPending();
			return REDACTION_MARK + "\n";
		}

		const cutGlobal =
			cutWord < n
				? cutWord < complete
					? this.tokenStarts[this.tokenHead + cutWord]!
					: this.partialStart
				: this.totalOffset;
		const emitLen = cutGlobal - this.baseOffset;
		const buf =
			this.pendingChunks.length === 1
				? this.pendingChunks[0]!
				: this.pendingChunks.join("");
		const emitRaw = buf.slice(0, emitLen);
		const rest = buf.slice(emitLen);
		this.pendingChunks = rest.length > 0 ? [rest] : [];
		this.pendingLen = rest.length;

		const fromIdx = this.tokenHead;
		const toIdx = fromIdx + cutWord;
		let hasLeak = false;
		for (let k = fromIdx; k < toIdx; k++) {
			if (this.tokenLeaked[k]) {
				hasLeak = true;
				break;
			}
		}

		let emitted: string;
		if (!hasLeak) {
			emitted = emitRaw;
		} else {
			this.everLeaked = true;
			emitted = rebuildFromTokens(
				emitRaw,
				this.baseOffset,
				this.tokenStarts,
				this.tokenEnds,
				this.tokenLeaked,
				fromIdx,
				toIdx,
			);
		}

		this.tokenHead = toIdx;
		this.baseOffset = cutGlobal;
		if (this.tokenHead >= 1024 && this.tokenHead * 2 >= this.tokenWords.length) {
			const shift = this.tokenHead;
			this.tokenWords = this.tokenWords.slice(shift);
			this.tokenStarts = this.tokenStarts.slice(shift);
			this.tokenEnds = this.tokenEnds.slice(shift);
			this.tokenLeaked = this.tokenLeaked.slice(shift);
			this.leakStart = this.leakStart.slice(shift);
			for (let k = 0; k < this.leakStart.length; k++) {
				if (this.leakStart[k]! >= 0) {
					this.leakStart[k] = Math.max(0, this.leakStart[k]! - shift);
				}
			}
			this.tokenHead = 0;
		}
		return emitted;
	}

	flush(): string {
		if (!this.protectedText) {
			const rest =
				this.pendingChunks.length <= 1
					? (this.pendingChunks[0] ?? "")
					: this.pendingChunks.join("");
			this.resetPending();
			return rest;
		}
		if (this.partialWord.length > 0) {
			this.finalizeWord(this.partialWord, this.partialStart, this.totalOffset);
			this.partialWord = "";
		}
		const buf =
			this.pendingChunks.length <= 1
				? (this.pendingChunks[0] ?? "")
				: this.pendingChunks.join("");
		const fromIdx = this.tokenHead;
		const toIdx = this.tokenWords.length;
		let hasLeak = false;
		for (let k = fromIdx; k < toIdx; k++) {
			if (this.tokenLeaked[k]) {
				hasLeak = true;
				break;
			}
		}
		const out = hasLeak
			? rebuildFromTokens(
					buf,
					this.baseOffset,
					this.tokenStarts,
					this.tokenEnds,
					this.tokenLeaked,
					fromIdx,
					toIdx,
				)
			: buf;
		if (hasLeak) this.everLeaked = true;
		this.resetPending();
		return out;
	}
}
