// Best-effort open a URL in the platform browser. Used by TUI hyperlink
// click handling (OSC 8 fallback when the terminal does not open natively).

import { spawn } from "node:child_process";

/**
 * Is `url` safe to hand to a platform launcher from untrusted chat text?
 * Requires an allowed scheme and rejects raw whitespace, quotes, and control
 * characters — none of which appear in a legitimate (%-encoded) URL and each of
 * which could break out of the launcher's argument. `&`/`|`/`<`/`>` are NOT
 * rejected (common in real query strings); winEscapeUrl neutralizes those for
 * the Windows cmd launcher instead. Pure and exported for tests.
 */
export function isOpenableUrl(url: unknown): url is string {
	if (!url || typeof url !== "string") return false;
	if (!/^(https?|file|vscode|cursor):/i.test(url)) return false;
	if (/[\s"'`]/.test(url)) return false;
	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1f\x7f]/.test(url)) return false;
	return true;
}

/**
 * Caret-escape cmd metacharacters so `cmd /c start "" <url>` cannot chain a
 * second command from a URL like "https://x&calc". cmd's escape char is `^`.
 * Only meaningful on Windows; pure and exported for tests.
 */
export function winEscapeUrl(url: string): string {
	return url.replace(/[&|<>^()]/g, (c) => `^${c}`);
}

/** Open `url` in the default browser/handler. Never throws. */
export function openUrl(url: string): void {
	if (!isOpenableUrl(url)) return;
	const cmd =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "cmd"
				: "xdg-open";
	const args =
		process.platform === "win32"
			? ["/c", "start", "", winEscapeUrl(url)]
			: [url];
	try {
		const child = spawn(cmd, args, { stdio: "ignore", detached: true });
		child.unref();
	} catch {
		/* user can copy the URL */
	}
}
