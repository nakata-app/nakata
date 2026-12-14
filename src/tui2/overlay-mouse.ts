// Pre-transcript overlay mouse router extracted from src/tui2/entry.ts.
// Handles Insights panel wheel/tabs, Session picker wheel/tabs/rows,
// and the scrolled-history jump-to-bottom pill.

import type { ParsedMouse } from "../termio/parse-keypress.ts";
import type { MouseMode } from "./mouse-mode.ts";
import { type SessionBrowserDeps, startSessionPickerTabIndex } from "./session-browser.ts";
import { matchedSessionPickerItems } from "./session-panel-model.ts";
import type {
	InsightsPanelHitMap,
	InsightsPanelView,
	SessionPickerHitMap,
	SessionPickerView,
} from "./view.ts";

export interface OverlayMouseDeps {
	getColumns: () => number;
	getMouseMode: () => MouseMode;
	showCopyHint: (hint: string, durationMs: number) => void;
	getInsightsPanel: () => InsightsPanelView | null;
	getInsightsPanelMax: (panel: InsightsPanelView) => number;
	getInsightsPanelHitMap: () => InsightsPanelHitMap | null;
	getSessionPicker: () => SessionPickerView | null;
	getSessionPickerHitMap: () => SessionPickerHitMap | null;
	sessionBrowser: SessionBrowserDeps;
	loadSessionPickerDetail: (sp: SessionPickerView) => void;
	getOverlayTapConsumed: () => boolean;
	setOverlayTapConsumed: (value: boolean) => void;
	getTranscriptScroll: () => number;
	setTranscriptScroll: (next: number) => void;
	getLastRenderedPlainLines: () => readonly string[];
	requestRender: () => void;
}

/**
 * Route mouse events owned by full-screen overlays or the scroll-to-bottom pill.
 * Returns `true` when the event was consumed and must not reach transcript mouse
 * selection/click dispatch.
 */
export function handleOverlayMouse(mouse: ParsedMouse, deps: OverlayMouseDeps): boolean {
	const insightsPanel = deps.getInsightsPanel();
	if (insightsPanel) {
		const isWheel =
			(mouse.button & 0x40) !== 0 ||
			(mouse.x10 && mouse.action === "release" && !deps.getOverlayTapConsumed());
		if (isWheel) {
			const wheelUp = mouse.x10
				? (mouse.button & 0x43) === 0x40
				: (mouse.button & 0x41) === 0x40;
			const max = deps.getInsightsPanelMax(insightsPanel);
			const cur = insightsPanel.scroll ?? 0;
			const next = Math.max(0, Math.min(max, cur + (wheelUp ? -2 : 2)));
			if (next !== cur) {
				insightsPanel.scroll = next;
				insightsPanel.focus = "content";
				deps.requestRender();
			}
			return true;
		}
		if (mouse.action === "release") {
			deps.setOverlayTapConsumed(false);
			return true;
		}
		const isLeftTap =
			mouse.action === "press" &&
			(mouse.button & 0x03) === 0 &&
			(mouse.button & 0x20) === 0;
		if (isLeftTap) {
			deps.setOverlayTapConsumed(true);
			const map = deps.getInsightsPanelHitMap();
			if (map && mouse.row === map.row) {
				const hit = map.tabs.find(
					(t) => mouse.col >= t.startCol - 1 && mouse.col <= t.endCol + 1,
				);
				if (hit) {
					insightsPanel.tab = hit.tab;
					insightsPanel.scroll = 0;
					insightsPanel.focus = "tabs";
					deps.requestRender();
				}
			}
		}
		return true;
	}

	const sessionPicker = deps.getSessionPicker();
	if (sessionPicker) {
		const isWheel =
			(mouse.button & 0x40) !== 0 ||
			(mouse.x10 && mouse.action === "release" && !deps.getOverlayTapConsumed());
		if (isWheel) {
			const wheelUp = mouse.x10
				? (mouse.button & 0x43) === 0x40
				: (mouse.button & 0x41) === 0x40;
			const total = matchedSessionPickerItems(sessionPicker).length;
			if (total > 0) {
				const next = Math.max(0, Math.min(total - 1, sessionPicker.selected + (wheelUp ? -1 : 1)));
				if (next !== sessionPicker.selected) {
					sessionPicker.selected = next;
					sessionPicker.confirmDelete = null;
					sessionPicker.confirmImport = null;
					sessionPicker.renaming = null;
					deps.loadSessionPickerDetail(sessionPicker);
					deps.requestRender();
				}
			}
			return true;
		}
		if (mouse.action === "release") {
			deps.setOverlayTapConsumed(false);
			return true;
		}
		const isLeftTap =
			mouse.action === "press" &&
			(mouse.button & 0x03) === 0 &&
			(mouse.button & 0x20) === 0;
		if (isLeftTap) {
			deps.setOverlayTapConsumed(true);
			const map = deps.getSessionPickerHitMap();
			if (map) {
				if (map.tabRow > 0 && mouse.row === map.tabRow) {
					const tabHit = map.tabs.find(
						(t) => mouse.col >= t.startCol - 1 && mouse.col <= t.endCol + 1,
					);
					if (tabHit && tabHit.tab !== sessionPicker.tab) {
						sessionPicker.tab = tabHit.tab;
						sessionPicker.selected = 0;
						sessionPicker.confirmDelete = null;
						sessionPicker.confirmImport = null;
						sessionPicker.renaming = null;
						startSessionPickerTabIndex(sessionPicker, deps.sessionBrowser);
						deps.loadSessionPickerDetail(sessionPicker);
						deps.requestRender();
						return true;
					}
				}
				const rowHit = map.rows.find(
					(r) => mouse.row === r.row && mouse.col >= r.leftCol && mouse.col <= r.rightCol,
				);
				if (rowHit) {
					sessionPicker.selected = rowHit.index;
					sessionPicker.confirmDelete = null;
					sessionPicker.confirmImport = null;
					sessionPicker.renaming = null;
					deps.loadSessionPickerDetail(sessionPicker);
					deps.requestRender();
				}
			}
		}
		return true;
	}

	if (
		deps.getTranscriptScroll() > 0 &&
		mouse.action === "press" &&
		(mouse.button & 0x03) === 0 &&
		(mouse.button & 0x20) === 0
	) {
		const clicked = deps.getLastRenderedPlainLines()[mouse.row - 1] ?? "";
		if (clicked.includes("(click)") || clicked.includes("viewing older history")) {
			deps.setTranscriptScroll(0);
			deps.requestRender();
			return true;
		}
	}

	return false;
}
