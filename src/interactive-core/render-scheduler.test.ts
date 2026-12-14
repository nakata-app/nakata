import { expect, test } from "bun:test";
import {
	createRenderScheduler,
	type RenderClock,
} from "./render-scheduler.ts";

test("same-turn requests coalesce to the newest version", () => {
	const microtasks: Array<() => void> = [];
	const rendered: number[] = [];
	const clock: RenderClock = {
		now: () => 0,
		queueMicrotask: task => microtasks.push(task),
		setTimeout: () => {
			throw new Error("unexpected timer");
		},
		clearTimeout: () => {},
	};
	const scheduler = createRenderScheduler({
		clock,
		frameIntervalMs: 0,
		render: version => rendered.push(version),
		onError: error => {
			throw error;
		},
	});

	for (let version = 1; version <= 10_000; version += 1) {
		scheduler.requestRender(version);
	}

	expect(rendered).toEqual([]);
	expect(microtasks).toHaveLength(1);
	microtasks.shift()!();
	expect(rendered).toEqual([10_000]);
});

test("continuous requests respect the frame interval", () => {
	let now = 0;
	const microtasks: Array<() => void> = [];
	const timers: Array<{ at: number; task: () => void }> = [];
	const rendered: Array<{ version: number; at: number }> = [];
	const clock: RenderClock = {
		now: () => now,
		queueMicrotask: task => microtasks.push(task),
		setTimeout: (task, delayMs) => {
			const timer = { at: now + delayMs, task };
			timers.push(timer);
			return timer;
		},
		clearTimeout: handle => {
			const index = timers.indexOf(
				handle as { at: number; task: () => void },
			);
			if (index >= 0) timers.splice(index, 1);
		},
	};
	const scheduler = createRenderScheduler({
		clock,
		frameIntervalMs: 16,
		render: version => rendered.push({ version, at: now }),
		onError: error => {
			throw error;
		},
	});

	scheduler.requestRender(1);
	microtasks.shift()!();
	scheduler.requestRender(2);

	expect(microtasks).toHaveLength(0);
	expect(timers).toHaveLength(1);
	expect(timers[0]!.at).toBe(16);
	now = 16;
	timers.shift()!.task();
	expect(rendered).toEqual([
		{ version: 1, at: 0 },
		{ version: 2, at: 16 },
	]);
});

test("a render failure is reported once and a newer version can render", () => {
	const microtasks: Array<() => void> = [];
	const errors: unknown[] = [];
	const rendered: number[] = [];
	const clock: RenderClock = {
		now: () => 0,
		queueMicrotask: task => microtasks.push(task),
		setTimeout: () => {
			throw new Error("unexpected timer");
		},
		clearTimeout: () => {},
	};
	const scheduler = createRenderScheduler({
		clock,
		frameIntervalMs: 0,
		render: version => {
			if (version === 1) throw new Error("paint failed");
			rendered.push(version);
		},
		onError: error => errors.push(error),
	});

	scheduler.requestRender(1);
	microtasks.shift()!();
	expect(errors).toHaveLength(1);
	expect(microtasks).toHaveLength(0);

	scheduler.requestRender(2);
	microtasks.shift()!();
	expect(rendered).toEqual([2]);
});
