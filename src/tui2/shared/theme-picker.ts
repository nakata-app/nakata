import type { ThemePickerView } from "../view-state.ts";

export function filteredThemeNames(picker: ThemePickerView): string[] {
	const query = (picker.query ?? "").trim().toLowerCase();
	return query ? picker.names.filter((name) => name.toLowerCase().includes(query)) : picker.names;
}

/** Returns true when Escape should close the picker. */
export function handleThemePickerKey(picker: ThemePickerView, key: string): boolean {
	const query = picker.query ?? "";
	if (key === "\x1b") {
		if (!query) return true;
		picker.query = "";
		picker.selected = 0;
	} else if (key === "\x1b[A") {
		picker.selected = Math.max(0, picker.selected - 1);
	} else if (key === "\x1b[B") {
		picker.selected = Math.min(Math.max(0, filteredThemeNames(picker).length - 1), picker.selected + 1);
	} else if (key === "\x7f" || key === "\b") {
		picker.query = query.slice(0, -1);
		picker.selected = 0;
	} else if (/^[^\x00-\x1f\x7f]+$/u.test(key) && query.length < 256) {
		picker.query = (query + key).slice(0, 256);
		picker.selected = 0;
	}
	return false;
}
