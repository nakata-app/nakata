import { spawnSync } from "node:child_process";

/**
 * Emits an OSC 52 sequence to write `text` to the terminal emulator's clipboard.
 * Over SSH (e.g. Termius on iOS, iTerm, Alacritty, Kitty), the remote terminal
 * emulator parses OSC 52 and places `text` into the user's client-side clipboard.
 */
export function emitOsc52(text: string): void {
	try {
		const b64 = Buffer.from(text, "utf8").toString("base64");
		const osc52 = `\x1b]52;c;${b64}\x07`;
		if (process.env.TMUX) {
			process.stdout.write(`\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`);
		} else if (process.env.STY) {
			process.stdout.write(`\x1bP\x1b]52;c;${b64}\x07\x1b\\`);
		} else {
			process.stdout.write(osc52);
		}
	} catch {
		// Terminal stdout write failure is non-fatal
	}
}

/**
 * Copies `text` to BOTH the client terminal clipboard (via OSC 52 over SSH)
 * AND the host platform clipboard (via `pbcopy` on macOS).
 */
export function copyToClipboard(text: string): boolean {
	emitOsc52(text);
	try {
		const res = spawnSync("pbcopy", [], { input: text, encoding: "utf8" });
		return res.status === 0;
	} catch {
		return false;
	}
}
