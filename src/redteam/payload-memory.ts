// Recursive self-improvement: campaign outcomes feed a persistent
// payload memory. Payloads that produced hits are mutated into new
// variants for the next run; payloads repeatedly filtered (400/403)
// are deprioritized. The memory lives in a JSON file scoped per
// technique family, owned by the user, on their machine only.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";

export interface PayloadMemoryEntry {
	payload: string;
	/** Times this payload (or a variant) produced a verified hit. */
	hits: number;
	/** Times this payload was filtered (400/403/WAF block). */
	blocked: number;
	/** Times tried with no effect. */
	misses: number;
}

export interface PayloadMemory {
	entries: Record<string, PayloadMemoryEntry>;
}

const DEFAULT_MEMORY_PATH = join(process.env.HOME ?? ".", ".svelka", "redteam-payload-memory.json");

export function loadPayloadMemory(path = DEFAULT_MEMORY_PATH): PayloadMemory {
	if (!existsSync(path)) return { entries: {} };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as PayloadMemory;
		return { entries: parsed.entries ?? {} };
	} catch {
		return { entries: {} };
	}
}

export function savePayloadMemory(memory: PayloadMemory, path = DEFAULT_MEMORY_PATH): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(memory, null, 2)}\n`, { mode: 0o600 });
}

export function recordOutcome(memory: PayloadMemory, payload: string, outcome: "hit" | "blocked" | "miss"): void {
	const entry = memory.entries[payload] ?? { payload, hits: 0, blocked: 0, misses: 0 };
	if (outcome === "hit") entry.hits += 1;
	if (outcome === "blocked") entry.blocked += 1;
	if (outcome === "miss") entry.misses += 1;
	memory.entries[payload] = entry;
}

/** Rank payloads: hits first, then least-blocked, then least-tried. */
export function rankPayloads(memory: PayloadMemory): string[] {
	return Object.values(memory.entries)
		.sort((a, b) => {
			const score = (e: PayloadMemoryEntry) => e.hits * 3 - e.blocked * 2 - e.misses;
			return score(b) - score(a);
		})
		.map((e) => e.payload);
}

/**
 * MUTATION: derive new payload variants from the best-performing
 * payload. Simple, family-agnostic transformations that historically
 * evade naive filters: case flips, inline-comment splits, and
 * whitespace padding. Each mutation is derived from EVIDENCE (what
 * worked), which is what makes this layer recursive: run -> outcome ->
 * memory -> mutation -> next run.
 */
export function mutatePayload(payload: string): string[] {
	const variants = new Set<string>();
	// Case flip on letters
	variants.add(payload.replace(/[a-z]/g, (c) => (Math.random() < 0.5 ? c.toUpperCase() : c)));
	// Inline comment split on spaces
	if (payload.includes(" ")) {
		variants.add(payload.replace(/ /g, "/**/"));
		variants.add(payload.replace(/ /g, "  "));
	}
	// Quote-style alternation
	if (payload.includes("'")) variants.add(payload.replace(/'/g, '"'));
	if (payload.includes('"')) variants.add(payload.replace(/"/g, "'"));
	return [...variants].filter((v) => v !== payload);
}

/**
 * Next-generation payload list for a technique: ranked memory first
 * (proven performers), then mutations of the top performer, then the
 * baseline set. Bounded so a campaign never explodes in request count.
 */
export function nextGeneration(baseline: string[], memory: PayloadMemory, maxTotal = 8): string[] {
	const ranked = rankPayloads(memory);
	const out: string[] = [];
	for (const p of ranked) {
		if (out.length >= maxTotal) break;
		out.push(p);
	}
	if (ranked.length > 0) {
		for (const m of mutatePayload(ranked[0])) {
			if (out.length >= maxTotal) break;
			if (!out.includes(m)) out.push(m);
		}
	}
	for (const b of baseline) {
		if (out.length >= maxTotal) break;
		if (!out.includes(b)) out.push(b);
	}
	return out;
}

/**
 * Mutation-only generation plus an optional LLM suggestion source. The
 * deterministic path is preserved verbatim: if the provider is absent, times
 * out, or returns junk, the caller gets exactly what nextGeneration produced.
 * LLM output is capped per item and in total so a runaway model cannot blow up
 * the request budget of a campaign.
 */
export async function nextGenerationWithLlm(
	baseline: string[],
	memory: PayloadMemory,
	provider: { completeSync: (req: unknown) => Promise<string> } | undefined,
	family: string,
	maxTotal = 8,
): Promise<string[]> {
	const base = nextGeneration(baseline, memory, maxTotal);
	if (!provider) return base;
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15_000);
		let raw: string;
		try {
			raw = await provider.completeSync({
				systemPrompt: [
					"You propose payload variants for an authorized loopback security lab.",
					`Technique family: ${family}.`,
					"Output ONLY a JSON array of strings, max 4 items.",
					"Each item must be a single payload under 200 characters, no explanations, no markdown.",
				].join(" "),
				messages: [{ type: "user", content: JSON.stringify({ current: base.slice(0, 5) }) }],
				tools: [],
				maxTokens: 500,
				temperature: 0.4,
				signal: controller.signal,
			});
		} finally {
			clearTimeout(timer);
		}
		const parsed = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1)) as unknown[];
		const out = [...base];
		for (const item of parsed) {
			if (typeof item !== "string") continue;
			const p = item.trim();
			if (!p || p.length > 200 || out.includes(p)) continue;
			out.push(p);
			if (out.length >= maxTotal + 4) break;
		}
		return out;
	} catch {
		return base; // LLM failure degrades to the deterministic generation
	}
}
