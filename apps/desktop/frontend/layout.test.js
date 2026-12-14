import { describe, expect, test } from "bun:test";
import {
	LEFT_MAX,
	LEFT_MIN,
	RAIL_MAX,
	RAIL_MIN,
	WEB_RAIL_MIN,
	TERM_MAX,
	TERM_MIN,
	clampLeftWidth,
	clampPaneWidth,
	clampRailWidth,
	clampWebRailWidth,
	clampTermHeight,
} from "./layout.js";

describe("clampRailWidth", () => {
	test("keeps values inside the range", () => {
		expect(clampRailWidth(300, 1280)).toBe(300);
		expect(clampRailWidth(RAIL_MIN, 1280)).toBe(RAIL_MIN);
		expect(clampRailWidth(RAIL_MAX, 1280)).toBe(RAIL_MAX);
	});
	test("clamps too-narrow widths to the minimum", () => {
		expect(clampRailWidth(10, 1280)).toBe(RAIL_MIN);
		expect(clampRailWidth(-50, 1280)).toBe(RAIL_MIN);
	});
	test("clamps too-wide widths to 55% of the viewport", () => {
		expect(clampRailWidth(2000, 1280)).toBe(Math.round(1280 * 0.55));
		expect(clampRailWidth(900, 800)).toBe(Math.round(800 * 0.55));
	});
	test("rounds fractional widths", () => {
		expect(clampRailWidth(301.6, 1280)).toBe(302);
	});
});

describe("clampWebRailWidth", () => {
	test("never squeezes the browser below its readable width", () => {
		expect(clampWebRailWidth(200, 1280)).toBe(WEB_RAIL_MIN);
		expect(clampWebRailWidth(300, 1280)).toBe(WEB_RAIL_MIN);
		expect(clampWebRailWidth(500, 1280)).toBe(500);
	});
	test("retains the viewport-width cap", () => {
		expect(clampWebRailWidth(9999, 1280)).toBe(Math.round(1280 * 0.55));
	});
});

describe("clampLeftWidth", () => {
	test("keeps values inside the range", () => {
		expect(clampLeftWidth(300, 1280)).toBe(300);
		expect(clampLeftWidth(LEFT_MIN, 1280)).toBe(LEFT_MIN);
		expect(clampLeftWidth(LEFT_MAX, 1280)).toBe(LEFT_MAX);
	});
	test("clamps too-narrow widths to the minimum", () => {
		expect(clampLeftWidth(10, 1280)).toBe(LEFT_MIN);
		expect(clampLeftWidth(-50, 1280)).toBe(LEFT_MIN);
	});
	test("clamps too-wide widths to 40% of the viewport", () => {
		expect(clampLeftWidth(2000, 1280)).toBe(Math.round(1280 * 0.4));
		expect(clampLeftWidth(900, 800)).toBe(Math.round(800 * 0.4));
	});
	test("rounds fractional widths", () => {
		expect(clampLeftWidth(301.6, 1280)).toBe(302);
	});
});	describe("clampTermHeight", () => {
	test("keeps values inside the range", () => {
		expect(clampTermHeight(300, 820)).toBe(300);
		expect(clampTermHeight(TERM_MIN, 820)).toBe(TERM_MIN);
		expect(clampTermHeight(TERM_MAX, 1200)).toBe(TERM_MAX);
	});
	test("clamps too-short heights to the minimum", () => {
		expect(clampTermHeight(10, 820)).toBe(TERM_MIN);
	});
	test("clamps too-tall heights to 60% of the viewport", () => {
		expect(clampTermHeight(2000, 820)).toBe(Math.round(820 * 0.6));
	});
});

describe("clampPaneWidth", () => {
	test("respects a custom ratio cap", () => {
		expect(clampPaneWidth(2000, 100, 1280, 0.3)).toBe(Math.round(1280 * 0.3));
	});
	test("respects a custom minimum", () => {
		expect(clampPaneWidth(5, 100, 1280, 0.5)).toBe(100);
	});
});
