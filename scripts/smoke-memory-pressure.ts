#!/usr/bin/env bun

import {
	EMERGENCY_GC_COOLDOWN_MS,
	EMERGENCY_GC_HARD_PRESSURE_BYTES,
	EMERGENCY_GC_PRESSURE_BYTES,
	isHardMemoryPressure,
	memoryPressureBytes,
	releaseTurnMemory,
	scheduleForcedMemoryExit,
	shouldRunEmergencyGc,
	startEmergencyGcMonitor,
} from "../src/utils/memory-pressure.ts";

let forcedExitCode: number | undefined;
let forcedExitDelay = 0;
let forcedExitCallback: (() => void) | undefined;
let forcedExitTimerUnref = false;
scheduleForcedMemoryExit(
	(code) => {
		forcedExitCode = code;
	},
	86,
	{
		setTimeout(callback, delayMs) {
			forcedExitCallback = callback;
			forcedExitDelay = delayMs;
			return {
				unref() {
					forcedExitTimerUnref = true;
				},
			} as unknown as ReturnType<typeof setTimeout>;
		},
	},
);
if (
	forcedExitCode !== undefined ||
	forcedExitDelay <= 0 ||
	forcedExitDelay > 1_000 ||
	!forcedExitTimerUnref
) {
	throw new Error("forced memory exit must allow brief cleanup without hanging");
}
forcedExitCallback?.();
if (forcedExitCode !== 86) {
	throw new Error("forced memory exit must terminate with recovery code 86");
}

let scheduled: (() => void) | undefined;
let scheduledEvery = 0;
let unrefCalled = false;
let cleared = false;
let monitorCalls = 0;
const fakeTimer = {
	unref() {
		unrefCalled = true;
	},
} as unknown as ReturnType<typeof setInterval>;
const stopMonitor = startEmergencyGcMonitor(
	() => {
		monitorCalls++;
	},
	undefined,
	{
		setInterval(callback, intervalMs) {
			scheduled = callback;
			scheduledEvery = intervalMs;
			return fakeTimer;
		},
		clearInterval(timer) {
			if (timer !== fakeTimer) throw new Error("cleared the wrong timer");
			cleared = true;
		},
	},
);
scheduled?.();
if (
	monitorCalls !== 1 ||
	scheduledEvery <= 0 ||
	!unrefCalled ||
	cleared
) {
	throw new Error("emergency monitor must run independently on an unref timer");
}
stopMonitor();
if (!cleared) throw new Error("emergency monitor stop must clear its timer");

let calls = 0;
let full: boolean | undefined;
releaseTurnMemory({
	gc(value: boolean) {
		calls++;
		full = value;
	},
});

if (calls !== 1 || full !== true) {
	throw new Error(`expected one full GC, got calls=${calls} full=${full}`);
}

releaseTurnMemory({});

const highRss = {
	rssBytes: EMERGENCY_GC_PRESSURE_BYTES + 1,
	heapBytes: 0,
	allocatorCommittedBytes: 0,
};
if (!shouldRunEmergencyGc(highRss, 100_000, Number.NEGATIVE_INFINITY)) {
	throw new Error("expected first high-RSS frame to request GC");
}
for (let frame = 1; frame <= 100; frame++) {
	if (
		shouldRunEmergencyGc(
			highRss,
			100_000 + Math.min(frame * 50, EMERGENCY_GC_COOLDOWN_MS - 1),
			100_000,
		)
	) {
		throw new Error(`GC repeated during cooldown at frame ${frame}`);
	}
}
if (
	!shouldRunEmergencyGc(
		highRss,
		100_000 + EMERGENCY_GC_COOLDOWN_MS,
		100_000,
	)
) {
	throw new Error("expected GC after cooldown elapsed");
}
const belowThreshold = {
	rssBytes: EMERGENCY_GC_PRESSURE_BYTES - 1,
	heapBytes: 0,
	allocatorCommittedBytes: 0,
};
if (shouldRunEmergencyGc(belowThreshold, 200_000, Number.NEGATIVE_INFINITY)) {
	throw new Error("sub-threshold RSS must not request GC");
}

const compressedHeapPressure = {
	rssBytes: 100 * 1024 * 1024,
	heapBytes: 80 * 1024 * 1024,
	allocatorCommittedBytes: EMERGENCY_GC_PRESSURE_BYTES + 1,
};
if (memoryPressureBytes(compressedHeapPressure) !== compressedHeapPressure.allocatorCommittedBytes) {
	throw new Error("allocator pressure must be visible when RSS is compressed");
}
if (!shouldRunEmergencyGc(compressedHeapPressure, 300_000, Number.NEGATIVE_INFINITY)) {
	throw new Error("compressed allocator pressure must request GC despite low RSS");
}

if (
	isHardMemoryPressure({
		rssBytes: 0,
		heapBytes: 0,
		allocatorCommittedBytes: EMERGENCY_GC_HARD_PRESSURE_BYTES - 1,
	})
) {
	throw new Error("sub-hard-limit pressure must not request controlled recovery");
}
if (
	!isHardMemoryPressure({
		rssBytes: 0,
		heapBytes: 0,
		allocatorCommittedBytes: EMERGENCY_GC_HARD_PRESSURE_BYTES + 1,
	})
) {
	throw new Error("post-GC hard pressure must request controlled recovery");
}

console.error("smoke-memory-pressure: passed");
