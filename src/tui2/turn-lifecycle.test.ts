import { describe, expect, test } from "bun:test";
import type { AttachedImage, VideoRef } from "../cli/at-mention.ts";
import type { LoraPendingTurn, TurnClosedFacts } from "./engine-event-bridge.ts";
import { finalizeTurn, prepareTurnSubmission } from "./turn-lifecycle.ts";
import type { TurnSummary } from "./view.ts";

describe("prepareTurnSubmission", () => {
	test("drops images with warning on non-vision models and formats attached video references", () => {
		const img: AttachedImage = {
			name: "shot.png",
			mediaType: "image/png",
			data: "AAAA",
			sizeBytes: 1200,
			path: "/tmp/shot.png",
		};
		const video: VideoRef = {
			name: "clip.mp4",
			mediaType: "video/mp4",
			width: 1920,
			height: 1080,
			durationSec: 12.4,
			codec: "h264",
			sizeBytes: 2 * 1024 * 1024,
			path: "/tmp/clip.mp4",
		};

		const nonVision = prepareTurnSubmission({
			text: "check these",
			internalSystem: false,
			model: "text-only-model",
			images: [img],
			videos: [video],
			supportsVision: () => false,
		});
		expect(nonVision.turnImages).toHaveLength(0);
		expect(nonVision.visionWarning).toContain("does not support images");
		expect(nonVision.sentText).toContain("[Video #1] clip.mp4");
		expect(nonVision.sentText).toContain("1920x1080");
		expect(nonVision.sentText).toContain("12s");

		const vision = prepareTurnSubmission({
			text: "check image",
			internalSystem: false,
			model: "vision-model",
			images: [img],
			videos: [],
			supportsVision: () => true,
		});
		expect(vision.visionWarning).toBeNull();
		expect(vision.turnImages).toHaveLength(1);

		const internal = prepareTurnSubmission({
			text: "<system-reminder>hi</system-reminder>",
			internalSystem: true,
			model: "text-only-model",
			images: [img],
			videos: [video],
		});
		expect(internal).toEqual({
			sentText: "<system-reminder>hi</system-reminder>",
			turnImages: [],
			visionWarning: null,
		});
	});
});

describe("finalizeTurn", () => {
	test("builds TurnSummary, settles LoRA, disarms authority gate, and dispatches continuation when idle", () => {
		let busy = true;
		let turnClosed: TurnClosedFacts | null = { outcome: "completed", input: 500, output: 120 };
		let turnErrored = false;
		let turnSummary: TurnSummary | null = null;
		const loraResolved: unknown[] = [];
		let loraPending: LoraPendingTurn | null = {
			spoken: "  Done!  ",
			error: null,
			resolve: (r) => loraResolved.push(r),
		};
		let gateCleared = 0;
		let drained = 0;
		let continuations = 0;
		let keepaliveArms = 0;
		let renders = 0;
		const applied: unknown[] = [];

		finalizeTurn({
			setBusy: (v) => {
				busy = v;
			},
			isBusy: () => busy,
			getTurnStartMs: () => 1000,
			getTurnClosed: () => turnClosed,
			setTurnClosed: (f) => {
				turnClosed = f;
			},
			getTurnErrored: () => turnErrored,
			setTurnErrored: (e) => {
				turnErrored = e;
			},
			setTurnSummary: (s) => {
				turnSummary = s;
			},
			getLoraPending: () => loraPending,
			setLoraPending: (p) => {
				loraPending = p;
			},
			getSessionId: () => "sess-42",
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			drainQueued: () => {
				drained += 1;
				return false;
			},
			getQueuedLength: () => 0,
			dispatchContinuation: () => {
				continuations += 1;
			},
			armCacheKeepalive: () => {
				keepaliveArms += 1;
			},
			requestRender: () => {
				renders += 1;
			},
			now: () => 3500,
			clearAuthorityGate: () => {
				gateCleared += 1;
			},
		});

		expect(busy).toBe(false);
		expect(turnClosed).toBeNull();
		expect(turnSummary).not.toBeNull();
		expect(loraPending).toBeNull();
		expect(loraResolved).toEqual([{ spoken: "Done!", error: null, session_id: "sess-42" }]);
		expect(gateCleared).toBe(1);
		expect(applied).toEqual([{ type: "finish" }]);
		expect(drained).toBe(1);
		expect(continuations).toBe(1);
		expect(keepaliveArms).toBe(1);
		expect(renders).toBe(1);
	});

	test("routes undrained pending system notices cleanly on normal vs aborted turn end without double-keepalive", () => {
		const calls: Array<{ abortedOrFailed: boolean }> = [];
		let busy = true;
		let keepaliveArms = 0;

		finalizeTurn({
			setBusy: (v) => {
				busy = v;
			},
			isBusy: () => busy,
			getTurnStartMs: () => 1000,
			getTurnClosed: () => ({ outcome: "VERIFIED", input: 10, output: 5 }),
			setTurnClosed: () => {},
			getTurnErrored: () => false,
			setTurnErrored: () => {},
			setTurnSummary: () => {},
			getLoraPending: () => null,
			setLoraPending: () => {},
			getSessionId: () => "sess-1",
			turnState: { apply: () => 0 },
			drainQueued: () => false,
			drainPendingSystem: (opts) => {
				calls.push(opts);
				busy = true;
				return true;
			},
			getQueuedLength: () => 0,
			dispatchContinuation: () => {},
			armCacheKeepalive: () => {
				keepaliveArms += 1;
			},
			requestRender: () => {},
		});
		expect(calls).toEqual([{ abortedOrFailed: false }]);
		// Starting a follow-up internalSystem turn must not prematurely arm idle keepalive.
		expect(keepaliveArms).toBe(0);

		const abortedCalls: Array<{ abortedOrFailed: boolean }> = [];
		busy = true;
		finalizeTurn({
			setBusy: (v) => {
				busy = v;
			},
			isBusy: () => busy,
			getTurnStartMs: () => 1000,
			getTurnClosed: () => null,
			setTurnClosed: () => {},
			getTurnErrored: () => false,
			setTurnErrored: () => {},
			setTurnSummary: () => {},
			getLoraPending: () => null,
			setLoraPending: () => {},
			getSessionId: () => "sess-1",
			turnState: { apply: () => 0 },
			drainQueued: () => false,
			drainPendingSystem: (opts) => {
				abortedCalls.push(opts);
				return false;
			},
			getQueuedLength: () => 0,
			dispatchContinuation: () => {},
			armCacheKeepalive: () => {},
			requestRender: () => {},
		});
		expect(abortedCalls).toEqual([{ abortedOrFailed: true }]);
	});
});
