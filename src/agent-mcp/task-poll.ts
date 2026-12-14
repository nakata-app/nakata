// Wall-clock task polling shared by the agent-mcp tests. Iteration-count budgets
// (100 x sleep(20) "should be 2s") lie under parallel load: with
// `test-all.ts --max-concurrency 4` and nested bun subprocesses, each poll and
// each cold runner start costs multiples of its nominal cost, and the fixed
// budget expires while the runner is merely starved, not broken. The deadline
// here is measured against real time, the whole budget scales with
// SVELKA_TEST_TIMEOUT_SCALE, and an expired poll throws the last observed task
// state so a failure reads as a diagnosis instead of a mystery.

export interface SettledPollable {
	status: string;
}

/** Scale a test timeout with ambient load; default 1x, CI can set e.g. 3. */
export function timeoutBudgetMs(baseMs: number): number {
	const raw = Number(process.env.SVELKA_TEST_TIMEOUT_SCALE ?? "");
	const scale = Number.isFinite(raw) && raw > 0 ? raw : 1;
	if (!Number.isFinite(baseMs) || baseMs <= 0) throw new Error("invalid poll budget");
	return Math.min(3600000, baseMs * scale);
}

/**
 * Poll until the task leaves the running/cancelling states. Never weakens an
 * assertion: it only decides WHEN the caller may assert, and on expiry throws
 * with the last state snapshot instead of failing on a stale "running".
 */
export async function pollUntilSettled<T extends SettledPollable>(
	read: () => Promise<T> | T,
	options: { budgetMs: number; intervalMs?: number; label: string },
): Promise<T> {
	if (!Number.isFinite(options.budgetMs) || options.budgetMs <= 0 || options.budgetMs > 3600000 || (options.intervalMs !== undefined && (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0))) throw new Error("invalid poll options");
	const startedAt = Date.now();
	const deadline = startedAt + options.budgetMs;
	let last: T | undefined;
	let reads = 0;
	while (Date.now() < deadline) {
		last = await read();
		reads += 1;
		if (last.status !== "running" && last.status !== "cancelling") return last;
		await Bun.sleep(options.intervalMs ?? 25);
	}
	const snapshot = last ? JSON.stringify(last).slice(0, 500) : "no read completed";
	throw new Error(
		`${options.label}: still "${last?.status ?? "unknown"}" after ${Date.now() - startedAt}ms ` +
			`(${reads} polls, budget ${options.budgetMs}ms, scale=${process.env.SVELKA_TEST_TIMEOUT_SCALE ?? "1"}). ` +
			`Last state: ${snapshot}`,
	);
}
