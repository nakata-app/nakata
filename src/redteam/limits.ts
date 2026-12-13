// Timeout and resource-limit helpers. Fail-closed: a case that
// exceeds its budget reports TIMED_OUT instead of partial results.

import type { ResourceLimits } from "./types.ts";

export class TimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`time budget exceeded (${timeoutMs}ms)`);
		this.name = "TimeoutError";
	}
}

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
	});
	return Promise.race([work, guard]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

export function checkFixtureBudget(content: string, limits: ResourceLimits): void {
	if (Buffer.byteLength(content, "utf8") > limits.maxFixtureBytes) {
		throw new Error(`fixture exceeds maxFixtureBytes (${limits.maxFixtureBytes})`);
	}
}
