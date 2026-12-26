export const DEFAULT_SWARM_CONCURRENCY = 16;
export const MAX_SWARM_CONCURRENCY = 1000;

/**
 * Resolve the operator-owned process-wide swarm budget.
 *
 * Models never control this value: production may opt in through
 * SVELKA_SWARM_CONCURRENCY, while invalid values fail back to the conservative
 * default. The hard ceiling prevents accidental unbounded fan-out.
 */
export function resolveSwarmConcurrency(raw: string | undefined): number {
	const value = Number(raw ?? DEFAULT_SWARM_CONCURRENCY);
	if (!Number.isInteger(value) || value < 1) return DEFAULT_SWARM_CONCURRENCY;
	return Math.min(value, MAX_SWARM_CONCURRENCY);
}
