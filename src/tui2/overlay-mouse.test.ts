import { describe, expect, test } from "bun:test";
import type { ParsedMouse } from "../termio/parse-keypress.ts";
import { handleOverlayMouse, type OverlayMouseDeps } from "./overlay-mouse.ts";
import type { SessionBrowserDeps } from "./session-browser.ts";
import type {
	InsightsPanelHitMap,
	InsightsPanelView,
	SessionPickerHitMap,
	SessionPickerView,
} from "./view.ts";

function makeMouse(overrides: Partial<ParsedMouse> = {}): ParsedMouse {
	return {
		kind: "mouse",
		sequence: "",
		button: 0,
		col: 10,
		row: 6,
		action: "press",
		...overrides,
	};
}

function makeDeps(overrides: Partial<OverlayMouseDeps> = {}) {
	let overlayTapConsumed = false;
	let transcriptScroll = 0;
	let renderCount = 0;
	let detailLoadCount = 0;
	const hints: { hint: string; durationMs: number }[] = [];

	const sessionBrowser: SessionBrowserDeps = {
		getCwd: () => "/tmp",
		requestRender: () => {
			renderCount += 1;
		},
		isCurrentPicker: () => false,
		isCurrentPanel: () => false,
	};

	const deps: OverlayMouseDeps = {
		getColumns: () => 80,
		getMouseMode: () => "off",
		showCopyHint: (hint, durationMs) => {
			hints.push({ hint, durationMs });
		},
		getInsightsPanel: () => null,
		getInsightsPanelMax: () => 10,
		getInsightsPanelHitMap: () => null,
		getSessionPicker: () => null,
		getSessionPickerHitMap: () => null,
		sessionBrowser,
		loadSessionPickerDetail: () => {
			detailLoadCount += 1;
		},
		getOverlayTapConsumed: () => overlayTapConsumed,
		setOverlayTapConsumed: (value) => {
			overlayTapConsumed = value;
		},
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScroll: (next) => {
			transcriptScroll = next;
		},
		getLastRenderedPlainLines: () => [],
		requestRender: () => {
			renderCount += 1;
		},
		...overrides,
	};

	return {
		deps,
		state: {
			get overlayTapConsumed() {
				return overlayTapConsumed;
			},
			get transcriptScroll() {
				return transcriptScroll;
			},
			set transcriptScroll(v: number) {
				transcriptScroll = v;
			},
			get renderCount() {
				return renderCount;
			},
			get detailLoadCount() {
				return detailLoadCount;
			},
			hints,
		},
	};
}

function makeInsightsPanel(overrides: Partial<InsightsPanelView> = {}): InsightsPanelView {
	return {
		tab: "status",
		range: "7d",
		statsView: "overview",
		focus: "tabs",
		copyNote: "",
		scroll: 0,
		version: "0.1.0",
		cwd: "/tmp",
		sessionId: "sess-1",
		model: "test-model",
		provider: "anthropic",
		permissionMode: "default",
		toolCount: 1,
		commandCount: 1,
		mcpConnected: [],
		mcpDeferred: [],
		activity: null,
		recentCost: null,
		planUsage: null,
		...overrides,
	} as InsightsPanelView;
}

describe("handleOverlayMouse", () => {
	test("routes insights panel wheel scrolling and tab clicks", () => {
		const panel = makeInsightsPanel({ tab: "status", scroll: 0 });
		const hitMap: InsightsPanelHitMap = {
			row: 3,
			tabs: [
				{ tab: "status", startCol: 4, endCol: 10 },
				{ tab: "usage", startCol: 15, endCol: 20 },
			],
		};
		const { deps, state } = makeDeps({
			getInsightsPanel: () => panel,
			getInsightsPanelMax: () => 5,
			getInsightsPanelHitMap: () => hitMap,
		});

		// Wheel down (0x41) scrolls +2 and focuses content
		expect(handleOverlayMouse(makeMouse({ button: 0x41, action: "press" }), deps)).toBe(true);
		expect(panel.scroll).toBe(2);
		expect(panel.focus).toBe("content");

		// Wheel down again clamps at max (5)
		expect(handleOverlayMouse(makeMouse({ button: 0x41, action: "press" }), deps)).toBe(true);
		expect(handleOverlayMouse(makeMouse({ button: 0x41, action: "press" }), deps)).toBe(true);
		expect(panel.scroll).toBe(5);

		// Left click on "usage" tab resets scroll and switches tab
		expect(handleOverlayMouse(makeMouse({ button: 0, action: "press", row: 3, col: 17 }), deps)).toBe(true);
		expect(panel.tab).toBe("usage");
		expect(panel.scroll).toBe(0);
		expect(panel.focus).toBe("tabs");
		expect(state.overlayTapConsumed).toBe(true);

		// Release clears overlayTapConsumed
		expect(handleOverlayMouse(makeMouse({ button: 0, action: "release", row: 3, col: 17 }), deps)).toBe(true);
		expect(state.overlayTapConsumed).toBe(false);
	});

	test("routes session picker wheel navigation and row/tab clicks", () => {
		const picker: SessionPickerView = {
			tab: "local",
			selected: 0,
			sessions: [
				{ id: "s1", label: "First" },
				{ id: "s2", label: "Second" },
				{ id: "s3", label: "Third" },
			],
			confirmDelete: { id: "s1", label: "First" },
			confirmImport: { source: "claude", id: "s1", label: "First" },
		};
		const hitMap: SessionPickerHitMap = {
			tabRow: 2,
			tabs: [
				{ tab: "local", startCol: 4, endCol: 9 },
				{ tab: "all", startCol: 12, endCol: 17 },
			],
			rows: [
				{ index: 0, row: 5, leftCol: 2, rightCol: 40 },
				{ index: 2, row: 7, leftCol: 2, rightCol: 40 },
			],
		};
		const { deps, state } = makeDeps({
			getSessionPicker: () => picker,
			getSessionPickerHitMap: () => hitMap,
		});

		// Wheel down moves selection 0 -> 1 and clears confirm state
		expect(handleOverlayMouse(makeMouse({ button: 0x41, action: "press" }), deps)).toBe(true);
		expect(picker.selected).toBe(1);
		expect(picker.confirmDelete).toBeNull();
		expect(picker.confirmImport).toBeNull();
		expect(state.detailLoadCount).toBe(1);

		// Clicking row 7 selects index 2
		expect(handleOverlayMouse(makeMouse({ button: 0, action: "press", row: 7, col: 10 }), deps)).toBe(true);
		expect(picker.selected).toBe(2);
		expect(state.detailLoadCount).toBe(2);

		// Release clears tap flag
		expect(handleOverlayMouse(makeMouse({ button: 0, action: "release", row: 7, col: 10 }), deps)).toBe(true);
		expect(state.overlayTapConsumed).toBe(false);
	});

	test("scroll-to-bottom banner click resets transcriptScroll only when scrolled up", () => {
		const { deps, state } = makeDeps({
			getLastRenderedPlainLines: () => [
				"normal transcript line",
				"↑ viewing older history — jump to bottom (click)",
			],
		});

		// Not scrolled up: does not consume
		expect(handleOverlayMouse(makeMouse({ row: 2, col: 10, action: "press", button: 0 }), deps)).toBe(false);

		// Scrolled up + click on ordinary row: does not consume
		state.transcriptScroll = 14;
		expect(handleOverlayMouse(makeMouse({ row: 1, col: 10, action: "press", button: 0 }), deps)).toBe(false);
		expect(state.transcriptScroll).toBe(14);

		// Scrolled up + click on banner row: jumps to bottom
		expect(handleOverlayMouse(makeMouse({ row: 2, col: 10, action: "press", button: 0 }), deps)).toBe(true);
		expect(state.transcriptScroll).toBe(0);
		expect(state.renderCount).toBe(1);
	});
});
