import { describe, expect, test } from "bun:test";
import { applyMouseEffects, type MouseEffectsDeps, type WirePickerState } from "./mouse-effects.ts";
import { initialMouseDragState, type MouseDragState } from "./mouse-handler.ts";
import type { SessionTabItem, SessionTabsHitMap } from "./view.ts";

function makeHarness(overrides: Partial<MouseEffectsDeps> = {}) {
	let columns = 140;
	let busy = false;
	let transcriptScroll = 0;
	let mouseDrag: MouseDragState = initialMouseDragState();
	let wirePicker: WirePickerState | null = null;
	let wireDockOpen = false;
	let sessionTabsCache: SessionTabItem[] = [
		{ id: "s1", title: "One", active: true },
		{ id: "s2", title: "Two", active: false },
	];
	let sessionTabsOpen = true;
	let lastSessionTabsHitMap: SessionTabsHitMap | null = {
		row: 1,
		items: [
			{ id: "s1", startCol: 1, endCol: 10, active: true, action: "switch" },
			{ id: "s2", startCol: 12, endCol: 20, active: false, action: "switch" },
		],
	};
	let timestampStage = 0;
	let hoveredSessionTabId: string | null = null;
	let hoveredWirePeerId: string | null = null;
	let hoveredWireTrigger = false;
	let hoveredOutputRow: number | null = null;
	const input = { text: "hello [Image #1] world", cursor: 22 };
	const copied: string[] = [];
	const hints: string[] = [];
	const activated: string[] = [];
	let freshStarts = 0;
	let renderCount = 0;
	let reconciled = 0;
	let refreshedWire = 0;
	let hasRows = false;

	const deps: MouseEffectsDeps = {
		getColumns: () => columns,
		isBusy: () => busy,
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScroll: (next) => {
			transcriptScroll = next;
		},
		getMouseDrag: () => mouseDrag,
		setMouseDrag: (next) => {
			mouseDrag = next;
		},
		copyText: (text) => copied.push(text),
		showCopyHint: (hint) => hints.push(hint),
		triggerInterrupt: () => {},
		turnState: {
			toggleCollapsed: () => 0,
			snapshot: () => ({
				rows: hasRows ? [{ kind: "user" }] : [],
			}) as never,
		},
		toggleVisibleTools: () => {},
		getWirePicker: () => wirePicker,
		setWirePicker: (next) => {
			wirePicker = next;
		},
		getWireDockOpen: () => wireDockOpen,
		setWireDockOpen: (open) => {
			wireDockOpen = open;
		},
		refreshWirePresence: () => {
			refreshedWire += 1;
		},
		getWireAgents: () => [
			{ id: "p1", hostname: "mac", live: "1s", status: "online" } as never,
			{ id: "p2", hostname: "old", live: "9m", status: "offline" } as never,
		],
		getInput: () => input,
		clearSelectionAndPasteChips: () => {},
		clearPasteChips: () => {},
		reconcileAttachments: () => {
			reconciled += 1;
		},
		getSessionTabsCache: () => sessionTabsCache,
		setSessionTabsCache: (tabs) => {
			sessionTabsCache = tabs;
		},
		setSessionTabsOpen: (open) => {
			sessionTabsOpen = open;
		},
		setLastSessionTabsHitMap: (map) => {
			lastSessionTabsHitMap = map;
		},
		activateSession: (id) => activated.push(id),
		startFreshSession: () => {
			freshStarts += 1;
		},
		getTimestampStage: () => timestampStage,
		setTimestampStage: (stage) => {
			timestampStage = stage;
		},
		getLastSessionTabsHitMap: () => lastSessionTabsHitMap,
		getLastWireHitMap: () => null,
		getLastRenderedPlainLines: () => ["plain line"],
		getHoveredSessionTabId: () => hoveredSessionTabId,
		setHoveredSessionTabId: (id) => {
			hoveredSessionTabId = id;
		},
		getHoveredWirePeerId: () => hoveredWirePeerId,
		setHoveredWirePeerId: (id) => {
			hoveredWirePeerId = id;
		},
		getHoveredWireTrigger: () => hoveredWireTrigger,
		setHoveredWireTrigger: (hovered) => {
			hoveredWireTrigger = hovered;
		},
		getHoveredOutputRow: () => hoveredOutputRow,
		setHoveredOutputRow: (row) => {
			hoveredOutputRow = row;
		},
		hoverBlockAtRow: () => null,
		requestRender: () => {
			renderCount += 1;
		},
		...overrides,
	};

	return {
		deps,
		state: {
			set columns(v: number) {
				columns = v;
			},
			set busy(v: boolean) {
				busy = v;
			},
			set hasRows(v: boolean) {
				hasRows = v;
			},
			get transcriptScroll() {
				return transcriptScroll;
			},
			get wireDockOpen() {
				return wireDockOpen;
			},
			get wirePicker() {
				return wirePicker;
			},
			get sessionTabsOpen() {
				return sessionTabsOpen;
			},
			get timestampStage() {
				return timestampStage;
			},
			get hoveredSessionTabId() {
				return hoveredSessionTabId;
			},
			get renderCount() {
				return renderCount;
			},
			get reconciled() {
				return reconciled;
			},
			get refreshedWire() {
				return refreshedWire;
			},
			get freshStarts() {
				return freshStarts;
			},
			input,
			copied,
			hints,
			activated,
		},
	};
}

describe("applyMouseEffects", () => {
	test("handles scroll, copy, copy-url, remove-attachment, and timestamp-cycle", () => {
		const { deps, state } = makeHarness();

		expect(applyMouseEffects([{ type: "scroll", delta: 5 }], deps)).toBe(false);
		expect(state.transcriptScroll).toBe(5);

		applyMouseEffects([{ type: "copy", text: "abc", from: 1, to: 1 }], deps);
		expect(state.copied).toEqual(["abc"]);
		expect(state.hints[0]).toContain("3 chars");

		applyMouseEffects([{ type: "copy-url", url: "https://example.com" }], deps);
		expect(state.copied).toEqual(["abc", "https://example.com"]);

		applyMouseEffects([{ type: "remove-attachment", kind: "Image", n: 1 }], deps);
		expect(state.input.text).toBe("hello world");
		expect(state.reconciled).toBe(1);

		applyMouseEffects([{ type: "timestamp-cycle" }], deps);
		expect(state.timestampStage).toBe(1);
		applyMouseEffects([{ type: "timestamp-cycle" }], deps);
		expect(state.timestampStage).toBe(0);
	});

	test("toggles wire dock on wide terminals and opens filtered online picker on narrow terminals", () => {
		const { deps, state } = makeHarness();
		state.columns = 160;
		applyMouseEffects([{ type: "toggle-wire-panel" }], deps);
		expect(state.wireDockOpen).toBe(true);
		expect(state.refreshedWire).toBe(1);

		state.columns = 60;
		applyMouseEffects([{ type: "close-wire-panel" }], deps);
		expect(state.wireDockOpen).toBe(false);

		applyMouseEffects([{ type: "toggle-wire-panel" }], deps);
		expect(state.wirePicker?.peers.map((p) => p.id)).toEqual(["p1"]);
	});

	test("guards session tab switching/new-session while busy or on empty session", () => {
		const { deps, state } = makeHarness();
		state.busy = true;
		applyMouseEffects([{ type: "switch-session", id: "s2" }], deps);
		expect(state.activated).toEqual([]);
		expect(state.hints.at(-1)).toContain("wait for turn");

		state.busy = false;
		applyMouseEffects([{ type: "new-session" }], deps);
		expect(state.freshStarts).toBe(0);
		expect(state.hints.at(-1)).toContain("Already on a new session");

		state.hasRows = true;
		applyMouseEffects([{ type: "new-session" }], deps);
		expect(state.freshStarts).toBe(1);
	});

	test("hover short-circuits rendering when target is unchanged and repaints on transition", () => {
		const { deps, state } = makeHarness();
		// Hover inactive tab s2 -> changes hover state -> 1 render, returns true
		expect(applyMouseEffects([{ type: "hover", row: 1, col: 15 }], deps)).toBe(true);
		expect(state.hoveredSessionTabId).toBe("s2");
		expect(state.renderCount).toBe(1);

		// Moving within same tab s2 -> zero additional renders, still returns true
		expect(applyMouseEffects([{ type: "hover", row: 1, col: 16 }], deps)).toBe(true);
		expect(state.renderCount).toBe(1);
	});
});
