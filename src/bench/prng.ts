// Seeded deterministic PRNG for benchmark suites.

export interface Rng {
	next(): number; // uint32
	/** Float in [0,1). */
	nextFloat(): number;
	/** Int in [min,max] inclusive. */
	int(min: number, max: number): number;
	/** True with probability p. */
	chance(p: number): boolean;
	/** Pick one element. */
	pick<T>(items: readonly T[]): T;
	/** Shuffle a copy (Fisher-Yates). */
	shuffle<T>(items: readonly T[]): T[];
}

/** Derive an episode-local seed without sharing mutable RNG state. */
export function deriveSeed(seed: number, label: string): number {
	let hash = (seed ^ 0x811c9dc5) >>> 0;
	for (let i = 0; i < label.length; i += 1) {
		hash ^= label.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash || 0x9e3779b9;
}

/** Labeled mechanism stream: an independent RNG for one decision mechanism. */
export function stream(seed: number, label: string): Rng {
	return createRng(deriveSeed(seed, label));
}

export function createRng(seed: number): Rng {
	let state = seed >>> 0 || 0x9e3779b9;
	const next = (): number => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
	const nextFloat = (): number => next() / 0x1_0000_0000;
	return {
		next,
		nextFloat,
		int: (min, max) => {
			const span = Math.max(0, max - min + 1);
			return min + (next() % span);
		},
		chance: (p) => nextFloat() < p,
		pick: (items) => items[Math.floor(nextFloat() * items.length)] ?? items[0]!,
		shuffle: (items) => {
			const out = [...items];
			for (let i = out.length - 1; i > 0; i -= 1) {
				const j = next() % (i + 1);
				[out[i], out[j]] = [out[j]!, out[i]!];
			}
			return out;
		},
	};
}
