// Reasoning-loop detector shared by the streaming watchdog and turn finalizer.
// Only clustered restatement (or a contiguous multi-sentence cycle) is a loop.
// Scattered plan reminders must not interrupt productive reasoning.

export interface ReasoningLoop {
	/** Representative original-case sentence (capped for message embedding). */
	sentence: string;
	/** Total occurrences of the representative, or near-duplicate cluster size. */
	count: number;
}

const MIN_SENTENCE_CHARS = 24;
export const REASONING_LOOP_REPEATS = 4;

// Stopwords are used ONLY for near-duplicate matching. Exact matching retains
// the entire canonical sentence, including every number and code identifier.
const STOPWORDS = new Set([
	"the", "and", "for", "with", "from", "into", "that", "this", "then",
	"will", "would", "should", "could", "about", "before", "after",
	"again", "just", "maybe", "please", "really", "still", "also",
	"have", "has", "had", "are", "was", "were", "not", "but",
	"you", "your", "let", "lets", "can", "our", "its", "some",
	"bir", "ve", "icin", "daha", "sonra", "once", "ben", "bunu",
	"ile", "olan", "diye", "gibi",
]);

function normalizeSentence(s: string): string {
	return s.normalize("NFKD").toLowerCase()
		.replace(/ı/g, "i")
		.replace(/\p{M}/gu, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^(?:(?:wait|hmm+|okay|ok|actually|well|alright|hold on|so|let['’]s see|bekle|peki|aslinda|tamam|bir dakika)[,:\s-]+)+/u, "")
		.replace(/[.!?…]+$/u, "")
		.trim();
}

function splitSentences(text: string): string[] {
	// Keep dots within "gateway.ts" and "3.14", but provider chunks can
	// concatenate "previous.Next" with NO intervening space. Treat an
	// uppercase letter after punctuation as a new sentence in that case.
	return (text.match(/[^\n]+?(?:[.!?…]+(?=\s|$|[A-ZÖÜİŞÇĞ])|$)/gm) ?? [])
		.map((sentence) => sentence.trim())
		.filter(Boolean);
}

// Preserve every numeric value, path, filename and explicit code symbol.
// Equal Jaccard scores must NEVER merge different steps, files or identifiers.
function identitySignature(sentence: string): string {
	const numbers = sentence.match(/\p{N}+/gu) ?? [];
	const code = sentence.match(
		/\x60[^\x60\n]+\x60|(?:[\p{L}\p{N}_-]+\/)+[\p{L}\p{N}_.-]+|(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}_-]+|[\p{L}$_][\p{L}\p{N}$_]*(?:_[\p{L}\p{N}$_]+)+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*/gu,
	) ?? [];
	return JSON.stringify([numbers, code]);
}

function contentTokens(normalized: string): Set<string> {
	return new Set((normalized.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
		(token) => token.length >= 3 && !STOPWORDS.has(token),
	));
}

function isNearDuplicate(a: Set<string>, b: Set<string>): boolean {
	if (a.size < 4 || b.size < 4) return false;
	let common = 0;
	for (const token of a) if (b.has(token)) common++;
	return common / (a.size + b.size - common) >= 0.65;
}

function sampleSentence(raw: string): string {
	return raw.length <= 160 ? raw : raw.slice(0, 159) + "...";
}

function strongestInWindow(indices: readonly number[], window: number): number {
	let strongest = 0;
	let start = 0;
	for (let end = 0; end < indices.length; end++) {
		while (indices[end]! - indices[start]! >= window) start++;
		strongest = Math.max(strongest, end - start + 1);
	}
	return strongest;
}

/**
 * Detect clustered exact repeats, contiguous period-2/3 cycles, and (only
 * when neither hits) same-target paraphrases in a bounded sentence window.
 * Runtime is linear in transcript size for fixed window / repeat threshold.
 */
export function detectReasoningLoop(
	text: string,
	minRepeats: number = REASONING_LOOP_REPEATS,
): ReasoningLoop | null {
	const threshold = Math.max(1, minRepeats);
	const window = threshold * 2;
	const records: Array<{ norm: string; raw: string }> = [];
	const positions = new Map<string, { indices: number[]; sample: string }>();

	for (const raw of splitSentences(text)) {
		const norm = normalizeSentence(raw);
		if (norm.length < MIN_SENTENCE_CHARS || !/[\p{L}\p{N}]/u.test(norm)) continue;
		const index = records.length;
		records.push({ norm, raw });
		const hit = positions.get(norm);
		if (hit) hit.indices.push(index);
		else positions.set(norm, { indices: [index], sample: sampleSentence(raw) });
	}

	let best: ReasoningLoop | null = null;
	let bestInWindow = 0;
	for (const hit of positions.values()) {
		const clustered = strongestInWindow(hit.indices, window);
		if (clustered < threshold) continue;
		if (best && (clustered < bestInWindow ||
			(clustered === bestInWindow && hit.indices.length <= best.count))) continue;
		best = { sentence: hit.sample, count: hit.indices.length };
		bestInWindow = clustered;
	}
	if (best) return best;

	// Each phase must repeat the same ordered block, with no intervening
	// unrelated valid sentences. Period 3 needs 12 positions at threshold 4,
	// beyond the 8-position exact-repeat window.
	for (const period of [2, 3]) {
		const span = period * threshold;
		for (let start = 0; start + span <= records.length; start++) {
			let repeats = true;
			for (let offset = period; offset < span; offset++) {
				if (records[start + offset]!.norm !== records[start + offset % period]!.norm) {
					repeats = false;
					break;
				}
			}
			if (repeats) {
				const first = records[start]!;
				return {
					sentence: sampleSentence(first.raw),
					count: positions.get(first.norm)!.indices.length,
				};
			}
		}
	}

	// O(N * window) candidate comparisons; no global fuzzy clustering. The
	// signature is checked before lexical similarity so a different number,
	// path or code token can never enter the same cluster.
	const candidates = records.map(({ norm, raw }) => ({
		raw,
		signature: identitySignature(raw),
		tokens: contentTokens(norm),
	}));
	let fuzzyBest: ReasoningLoop | null = null;
	for (let start = 0; start < candidates.length; start++) {
		const anchor = candidates[start]!;
		if (anchor.tokens.size < 4) continue;
		let count = 1;
		for (let next = start + 1; next < Math.min(start + window, candidates.length); next++) {
			const candidate = candidates[next]!;
			if (candidate.signature !== anchor.signature) continue;
			if (isNearDuplicate(anchor.tokens, candidate.tokens)) count++;
		}
		if (count >= threshold && (!fuzzyBest || count > fuzzyBest.count)) {
			fuzzyBest = { sentence: sampleSentence(anchor.raw), count };
		}
	}
	return fuzzyBest;
}
