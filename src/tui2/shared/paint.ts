import { colorToAnsi } from "./theme.ts";

export const RESET = "\x1b[0m";

/** Paint `text` in `color` (hex or theme colour string) with a trailing reset. */
export function paint(text: string, color: string | undefined): string {
	if (!color || text.length === 0) return text;
	return `${colorToAnsi(color)}${text}${RESET}`;
}

/** Like paint, but bold. */
export function paintBold(text: string, color: string | undefined): string {
	if (!color || text.length === 0) return text;
	return `\x1b[1m${colorToAnsi(color)}${text}${RESET}`;
}
