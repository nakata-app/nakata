// Pure layout helpers for the resizable panes (M3). DOM-free so the clamp
// logic is unit-testable; the pointer wiring lives in app.js.

export const RAIL_MIN = 200;
export const RAIL_MAX = 560;
export const WEB_RAIL_MIN = 440; // Web pages need a readable viewport; smaller widths overflow native WKWebView.
export const LEFT_MIN = 150;
export const LEFT_MAX = 420;

/**
 * Generic pane-width clamp. Clamps into [min, max(min+1, viewport*ratio)] —
 * the ratio cap keeps a pane from swallowing the window on narrow screens.
 * Returns the rounded, clamped value.
 */
export function clampPaneWidth(width, min, viewportWidth = 1280, maxRatio = 0.55) {
	const max = Math.max(min + 1, Math.round(viewportWidth * maxRatio));
	return Math.min(max, Math.max(min, Math.round(width)));
}

/** Right rail: 200px floor, up to 55% of the viewport. */
export function clampRailWidth(width, viewportWidth = 1280) {
	return clampPaneWidth(width, RAIL_MIN, viewportWidth, 0.55);
}

/** Browser pane: keep enough horizontal space for a usable page and toolbar. */
export function clampWebRailWidth(width, viewportWidth = 1280) {
	return clampPaneWidth(width, WEB_RAIL_MIN, viewportWidth, 0.55);
}

/** Left panel: 150px floor, up to 40% of the viewport. */
export function clampLeftWidth(width, viewportWidth = 1280) {
	return clampPaneWidth(width, LEFT_MIN, viewportWidth, 0.4);
}

export const TERM_MIN = 120;
export const TERM_MAX = 560;

/** Bottom terminal pane: 120px floor, up to 60% of the viewport height. */
export function clampTermHeight(height, viewportHeight = 820) {
	return clampPaneWidth(height, TERM_MIN, viewportHeight, 0.6);
}
