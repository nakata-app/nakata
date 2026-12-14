import { CHAFA_MOON_ANSI } from "./assets/svelka-moon-chafa.ts";

export type TerminalImageProtocol = "iterm2" | "kitty";
export const KITTY_LOGO_IMAGE_ID = 1_395_816;
export const TERMINAL_MOON_WIDTH = 12;
export const TERMINAL_MOON_HEIGHT = 6;
export { CHAFA_MOON_ANSI };
export const CHAFA_MOON_VISIBLE = CHAFA_MOON_ANSI.trimEnd()
	.split("\n")
	.slice(1, -1)
	.join("\n");

const ESC = "\x1b";
const ST = `${ESC}\\`;
const SAVE_CURSOR = `${ESC}7`;
const RESTORE_CURSOR = `${ESC}8`;

export function terminalHasImageRoom(columns: number, rows: number): boolean {
	return columns >= 50 && rows >= 22;
}

export function detectTerminalImageProtocol(
	env: Record<string, string | undefined> = process.env,
): TerminalImageProtocol | null {
	const setting = env.SVELKA_TERMINAL_GRAPHICS?.trim().toLowerCase();
	if (["0", "false", "off", "none"].includes(setting ?? "")) return null;
	// Native image escapes need explicit passthrough handling inside multiplexers.
	// Keep the fallback honest until that path is implemented and tested.
	if (env.TMUX || env.STY) return null;

	const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
	const term = (env.TERM ?? "").toLowerCase();
	if (termProgram === "iterm.app" || env.LC_TERMINAL === "iTerm2") {
		return "iterm2";
	}
	if (
		env.KITTY_WINDOW_ID ||
		term.includes("kitty") ||
		term.includes("ghostty") ||
		termProgram.includes("ghostty") ||
		termProgram.includes("wezterm")
	) {
		return "kitty";
	}
	return null;
}

export function shouldUseAnsiMoon(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const setting = env.SVELKA_TERMINAL_GRAPHICS?.trim().toLowerCase();
	if (["0", "false", "off", "none"].includes(setting ?? "")) return false;
	return detectTerminalImageProtocol(env) === null;
}

/** Drop trailing blank cells from an ANSI line, keeping all escape codes
 *  that precede the final visible glyph. Used before background-painting so
 *  the colored band never spans dead space (tui2 has no rawWidth cap). */
export function trimTrailingBlankCells(line: string): string {
	const re = /\x1b\[[0-9;]*m|./g;
	const visibleTokens: { end: number; text: string }[] = [];
	let m: RegExpExecArray | null;
	while ((m = re.exec(line))) {
		if (!m[0].startsWith("\x1b")) {
			visibleTokens.push({ end: m.index + m[0].length, text: m[0] });
		}
	}
	let lastNonBlankEnd = 0;
	for (let i = visibleTokens.length - 1; i >= 0; i--) {
		const token = visibleTokens[i]!;
		if (token.text.trim() !== "") {
			lastNonBlankEnd = token.end;
			break;
		}
	}
	return lastNonBlankEnd === 0 ? line : line.slice(0, lastNonBlankEnd);
}

export function applyAnsiBackground(
	ansi: string,
	backgroundColor?: string,
): string {
	if (!backgroundColor) return ansi;
	const rgb = backgroundColor.match(
		/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/,
	);
	if (!rgb) return ansi;
	const prefix = `${ESC}[48;2;${rgb[1]};${rgb[2]};${rgb[3]}m`;
	return ansi
		.split("\n")
		.map((line) => {
			// Trailing blanks must NOT take the background: otherwise the
			// centered moon paints a colored band across the whole row in tui2
			// (which has no rawWidth cap, unlike tui1's 24-cell limit).
			const trimmed = trimTrailingBlankCells(line);
			return `${prefix}${trimmed}${ESC}[49m`;
		})
		.join("\n");
}

export function encodeITermImage(
	base64: string,
	widthCells: number,
	heightCells: number,
): string {
	return `${ESC}]1337;File=inline=1;width=${widthCells};height=${heightCells};preserveAspectRatio=1:${base64}\x07`;
}

export function encodeKittyImage(
	base64: string,
	widthCells: number,
	heightCells: number,
): string {
	const chunks = base64.match(/.{1,4096}/g) ?? [""];
	return chunks
		.map((chunk, index) => {
			const more = index < chunks.length - 1 ? 1 : 0;
			const control =
				index === 0
					? `a=T,f=100,t=d,i=${KITTY_LOGO_IMAGE_ID},c=${widthCells},r=${heightCells},q=2,C=1,m=${more}`
					: `m=${more}`;
			return `${ESC}_G${control};${chunk}${ST}`;
		})
		.join("");
}

export function removeKittyImage(): string {
	return `${ESC}_Ga=d,d=I,i=${KITTY_LOGO_IMAGE_ID},q=2${ST}`;
}

export { RESTORE_CURSOR, SAVE_CURSOR };