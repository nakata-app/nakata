import { expect, test } from "bun:test";
import { createProgressEventBatcher } from "./shared/progress-batcher.ts";

test("dispose is terminal and late progress cannot schedule another flush", async () => {
	const flushed: string[][] = [];
	const batcher = createProgressEventBatcher<string>(60_000, (items) => flushed.push(items));
	batcher.push("before");
	batcher.dispose(true);
	batcher.push("late");
	batcher.push("late-terminal", true);
	await Promise.resolve();
	await Promise.resolve();
	expect(flushed).toEqual([["before"]]);
});

test("dispose without flushing also cancels a queued immediate microtask", async () => {
	const flushed: string[][] = [];
	const batcher = createProgressEventBatcher<string>(60_000, (items) => flushed.push(items));
	batcher.push("terminal", true);
	batcher.dispose(false);
	await Promise.resolve();
	await Promise.resolve();
	expect(flushed).toEqual([]);
});
