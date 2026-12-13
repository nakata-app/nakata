import { describe, expect, test } from "bun:test";
import type { ParsedMouse } from "../termio/parse-keypress.ts";
import { handleOverlayMouse, type OverlayMouseDeps } from "./overlay-mouse.ts";
import type { SessionBrowserDeps } from "./session-browser.ts";
import type {
	ImageWizardView,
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
	let wizardDragAnchor: number | null = null;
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
		getImageWizard: () => null,
		getWizardDragAnchor: () => wizardDragAnchor,
		setWizardDragAnchor: (anchor) => {
			wizardDragAnchor = anchor;
		},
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
			get wizardDragAnchor() {
				return wizardDragAnchor;
			},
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

function makeImageWizard(prompt = "hello world"): ImageWizardView {
	return {
		step: "prompt",
		model: "nakata-pro",
		mode: "t2i",
		stylist: false,
		sel: 0,
		dropInput: "",
		paths: [],
		prompt,
		promptCursor: 0,
		promptSel: null,
		aspect: "16:9",
		resolution: "1K",
		settingsRow: 0,
		saveDefault: false,
		status: "",
		error: "",
		enhancing: false,
		assistErr: "",
		deha: null,
		dehaSel: 0,
		refImages: [],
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
	test("handles Image Studio prompt click, drag selection, and release without copying when mouseMode=off", () => {
		const wizard = makeImageWizard("hello world");
		const { deps, state } = makeDeps({
			getImageWizard: () => wizard,
			getMouseMode: () => "off",
		});

		// Row 6, col 7 -> index 2 ("l" in "hello world"); firstPromptRow=6, col offset=5.
		expect(handleOverlayMouse(makeMouse({ action: "press", row: 6, col: 7, button: 0 }), deps)).toBe(true);
		expect(wizard.promptCursor).toBe(2);
		expect(state.wizardDragAnchor).toBe(2);
		expect(wizard.promptSel).toBeNull();

		// Motion to col 11 -> index 6 -> selection [2, 6]
		expect(handleOverlayMouse(makeMouse({ action: "press", row: 6, col: 11, button: 0x20 }), deps)).toBe(true);
		expect(wizard.promptSel).toEqual([2, 6]);

		// Release finalizes selection and clears anchor; mouseMode=off skips clipboard copy
		expect(handleOverlayMouse(makeMouse({ action: "release", row: 6, col: 12, button: 0 }), deps)).toBe(true);
		expect(wizard.promptSel).toEqual([2, 7]);
		expect(state.wizardDragAnchor).toBeNull();
		expect(state.hints).toHaveLength(0);
		expect(state.renderCount).toBe(3);

		// Press outside prompt rows falls through to transcript mouse handler
		expect(handleOverlayMouse(makeMouse({ action: "press", row: 1, col: 7, button: 0 }), deps)).toBe(false);
	});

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
