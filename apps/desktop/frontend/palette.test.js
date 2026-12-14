import { expect, test } from "bun:test";
import { createPalette, filterPalette } from "./palette.js";

const commands = [
	{ id: "new-session", title: "New session", hint: "start a fresh thread" },
	{ id: "open-artifacts", title: "Open artifacts", hint: "session outputs" },
	{ id: "open-settings", title: "Open settings", hint: "workspace, model" },
	{ id: "toggle-files", title: "Toggle files rail", hint: "right sidebar" },
	{ id: "switch-mode", title: "Switch permission mode", hint: "Edit, Review, Plan" },
];

test("empty query returns every command in order", () => {
	const palette = createPalette(commands);

	expect(filterPalette(palette, "")).toEqual(commands);
});

test("prefix matches rank above substring matches", () => {
	const palette = createPalette(commands);

	const results = filterPalette(palette, "open");
	expect(results.map((c) => c.id)).toEqual([
		"open-artifacts",
		"open-settings",
	]);
});

test("substring matches still surface and keep registration order", () => {
	const palette = createPalette(commands);

	const results = filterPalette(palette, "permission");
	expect(results.map((c) => c.id)).toEqual(["switch-mode"]);
});

test("matching against title and hint finds commands by either field", () => {
	const palette = createPalette(commands);

	expect(filterPalette(palette, "right sidebar").map((c) => c.id)).toEqual([
		"toggle-files",
	]);
	expect(filterPalette(palette, "artifacts").map((c) => c.id)).toEqual([
		"open-artifacts",
	]);
});

test("unrelated query returns nothing", () => {
	const palette = createPalette(commands);

	expect(filterPalette(palette, "zzz")).toEqual([]);
});
