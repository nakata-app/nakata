import type { ParsedMouse } from "../termio/parse-keypress.ts";

// Locale-neutral suffix check. The row itself is a standalone, right-aligned
// timestamp line, so the hitbox is its entire non-space label (including a
// localized expanded date), not a guessed English month-name pattern.
const CLOCK_SUFFIX = /\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?$/i;

export function isMessageTimestampClick(
	mouse: ParsedMouse,
	plainLines: readonly string[],
): boolean {
	if (mouse.action !== "press" || (mouse.button & 3) !== 0) return false;
	const line = plainLines[mouse.row - 1] ?? "";
	const label = line.trimStart().trimEnd();
	if (!label || !CLOCK_SUFFIX.test(label)) return false;
	const start = line.length - line.trimStart().length + 1;
	const end = line.trimEnd().length;
	return mouse.col >= start && mouse.col <= end;
}
