import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { createComposerAutocomplete } from "./composer-autocomplete.ts";
import { createFrameController } from "./frame-controller.ts";
import { initialMouseDragState } from "./mouse-handler.ts";
import { createOverlayStore } from "./overlay-store.ts";
import { getTheme } from "./shared/theme.ts";
import type { ViewState } from "./view.ts";

function makeSink(): NodeJS.WriteStream {
	const sink = new Writable({
		write(_chunk, _enc, cb) {
			cb();
		},
	}) as unknown as NodeJS.WriteStream;
	return sink;
}

describe("createFrameController", () => {
	test("caches welcome recent sessions on frame 1 so frame 2 does not re-scan disk, refreshes after 10s, and strips ANSI on commit", () => {
		let clock = 10_000;
		let recentLoads = 0;
		const turnState = createTurnState({ maxRows: 100, maxLiveTextBytes: 10_000 });
		const input = { text: "", cursor: 0, history: [], historyIndex: 0 };
		const overlays = createOverlayStore({ requestRender: () => {} });
		const autocomplete = createComposerAutocomplete({
			getCwd: () => "/proj",
			commandNames: ["help"],
			getInput: () => input,
		});

		const frameCtl = createFrameController({
			activeRenderView: () => ["\x1b[32mhello\x1b[0m", "world"],
			turnState,
			overlays,
			input,
			autocompleteCache: autocomplete.cache,
			commandDescriptions: new Map([["help", "Help"]]),
			getMenuIdx: () => 0,
			setMenuIdx: () => {},
			getCwd: () => "/proj",
			getActiveSessionId: () => "sess-1",
			getTheme: () => getTheme("aurora"),
			isBusy: () => false,
			getTranscriptScroll: () => 0,
			getLastMaxScroll: () => 0,
			getLastScrolledBannerRows: () => 0,
			getMouseDrag: () => initialMouseDragState(),
			getSessionTabsOpen: () => false,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			getSessionTabsSessionId: () => "",
			setSessionTabsSessionId: () => {},
			buildDynamicViewState: () => ({}) as ViewState,
			onTranscriptRows: () => {},
			onWireHitMap: () => {},
			onSessionTabsHitMap: () => {},
			onInsightsPanelHitMap: () => {},
			onSessionPickerHitMap: () => {},
			onLayout: () => {},
			remoteSession: true,
			output: makeSink(),
			loadRecentSessions: () => {
				recentLoads += 1;
				return [];
			},
			listRunningBgCount: () => 0,
			getDimensions: () => ({ width: 80, height: 24 }),
			now: () => clock,
		});

		// Frame 1 at t=10000 loads recent sessions once.
		frameCtl.renderNow();
		expect(recentLoads).toBe(1);
		expect(frameCtl.getLastRenderedPlainLines()).toEqual(["hello", "world"]);

		// Frame 2 at t=10048 (48ms later) must NOT re-scan disk (Bug #5 regression guard).
		clock += 48;
		frameCtl.renderNow();
		expect(recentLoads).toBe(1);

		// Frame 3 after >10s refreshes the cache.
		clock += 10_500;
		frameCtl.renderNow();
		expect(recentLoads).toBe(2);

		// Once a user row exists, welcome hides and cache drops.
		turnState.apply({ type: "user", content: "hi" });
		frameCtl.renderNow();
		expect(recentLoads).toBe(2);

		frameCtl.dispose();
	});

	test("suppresses rendering while terminalSuspended is true", async () => {
		let renderCount = 0;
		const turnState = createTurnState({ maxRows: 100, maxLiveTextBytes: 10_000 });
		const input = { text: "", cursor: 0, history: [], historyIndex: 0 };
		const overlays = createOverlayStore({ requestRender: () => {} });
		const autocomplete = createComposerAutocomplete({
			getCwd: () => "/proj",
			commandNames: [],
			getInput: () => input,
		});

		const frameCtl = createFrameController({
			activeRenderView: () => {
				renderCount += 1;
				return ["ok"];
			},
			turnState,
			overlays,
			input,
			autocompleteCache: autocomplete.cache,
			commandDescriptions: new Map(),
			getMenuIdx: () => 0,
			setMenuIdx: () => {},
			getCwd: () => "/proj",
			getActiveSessionId: () => "sess-1",
			getTheme: () => getTheme("aurora"),
			isBusy: () => false,
			getTranscriptScroll: () => 0,
			getLastMaxScroll: () => 0,
			getLastScrolledBannerRows: () => 0,
			getMouseDrag: () => initialMouseDragState(),
			getSessionTabsOpen: () => false,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			getSessionTabsSessionId: () => "",
			setSessionTabsSessionId: () => {},
			buildDynamicViewState: () => ({}) as ViewState,
			onTranscriptRows: () => {},
			onWireHitMap: () => {},
			onSessionTabsHitMap: () => {},
			onInsightsPanelHitMap: () => {},
			onSessionPickerHitMap: () => {},
			onLayout: () => {},
			remoteSession: true,
			frameIntervalMs: 5,
			output: makeSink(),
			loadRecentSessions: () => [],
			listRunningBgCount: () => 0,
			getDimensions: () => ({ width: 80, height: 24 }),
		});

		frameCtl.setTerminalSuspended(true);
		frameCtl.requestRender();
		await new Promise((r) => setTimeout(r, 20));
		expect(renderCount).toBe(0);

		frameCtl.setTerminalSuspended(false);
		frameCtl.requestRender();
		const deadline = Date.now() + 1_000;
		while (renderCount === 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(renderCount).toBeGreaterThan(0);

		frameCtl.dispose();
	});
});
