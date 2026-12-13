import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { createOverlayKeyHandler } from "./shared/overlay-keys.ts";
import { createSubmitHandler } from "./shared/submit-handler.ts";
import { getTheme } from "./shared/theme.ts";
import { filteredThemeNames, handleThemePickerKey } from "./shared/theme-picker.ts";
import { renderThemePicker, type ThemePickerView } from "./view.ts";

describe("theme picker search rendering", () => {
	test("filters names case-insensitively and previews the filtered selection", () => {
		const picker = { names: ["graphite", "amber", "amethyst"], current: "graphite", selected: 1, query: " AM " };
		const text = renderThemePicker(picker, 80, getTheme("graphite"), 24).map(stripVTControlCharacters).join("\n");
		expect(text).toContain("2/3");
		expect(text).toContain("❯  2.  amethyst");
		expect(text).not.toContain("1.  graphite");
		expect(text).toContain("Esc clear search");
	});
	test("shows an empty result instead of a misleading theme preview", () => {
		const picker = { names: ["graphite"], current: "graphite", selected: 0, query: "missing" };
		const text = renderThemePicker(picker, 80, getTheme("graphite"), 24).map(stripVTControlCharacters).join("\n");
		expect(text).toContain('No themes match "missing"');
		expect(text).not.toContain("❯  1.");
	});
});

describe("theme picker search keyboard", () => {
	test("typing resets selection, arrows follow filtered results, Backspace edits, and Escape clears before closing", () => {
		const picker: ThemePickerView = { names: ["graphite", "amber", "amethyst"], current: "graphite", selected: 2, query: "" };
		handleThemePickerKey(picker, "am");
		expect(picker.selected).toBe(0);
		expect(filteredThemeNames(picker)).toEqual(["amber", "amethyst"]);
		handleThemePickerKey(picker, "\x1b[B");
		handleThemePickerKey(picker, "\x1b[B");
		expect(picker.selected).toBe(1);
		handleThemePickerKey(picker, "\x1b[A");
		expect(picker.selected).toBe(0);
		handleThemePickerKey(picker, "e");
		expect(filteredThemeNames(picker)).toEqual(["amethyst"]);
		handleThemePickerKey(picker, "\x7f");
		expect(picker.query).toBe("am");
		expect(handleThemePickerKey(picker, "\x1b")).toBe(false);
		expect(picker.query).toBe("");
		expect(handleThemePickerKey(picker, "\x1b")).toBe(true);
	});
	test("empty results keep selection nonnegative and ignore navigation/control keys", () => {
		const picker: ThemePickerView = { names: ["graphite"], current: "graphite", selected: 0, query: "missing" };
		for (const key of ["\x1b[B", "\x1b[A", "\x1b[C", "\t"]) handleThemePickerKey(picker, key);
		expect(picker.selected).toBe(0);
		expect(picker.query).toBe("missing");
	});
	test("production overlay and submit handlers apply the filtered theme and retain no-match searches", () => {
		let picker: ThemePickerView | null = { names: ["graphite", "amber", "amethyst"], current: "graphite", selected: 2, query: "" };
		const applied: string[] = [];
		const deps = new Proxy({
			getInputText: () => "",
			getThemePicker: () => picker,
			setThemePicker: (next: ThemePickerView | null) => { picker = next; },
			applyTheme: (name: string) => applied.push(name),
		}, { get: (target, key) => Reflect.get(target, key) ?? (() => null) });
		const onKey = createOverlayKeyHandler(deps as never);
		const submit = createSubmitHandler(deps as never);
		onKey({ type: "overlay-key", key: "am" });
		onKey({ type: "overlay-key", key: "\x1b[B" });
		submit();
		expect(applied).toEqual(["amethyst"]);
		expect(picker).toBeNull();
		picker = { names: ["graphite"], current: "graphite", selected: 0, query: "missing" };
		submit();
		expect(picker).not.toBeNull();
		expect(applied).toEqual(["amethyst"]);
		onKey({ type: "overlay-key", key: "\x1b" });
		expect(picker?.query).toBe("");
		onKey({ type: "overlay-key", key: "\x1b" });
		expect(picker).toBeNull();
	});
});
