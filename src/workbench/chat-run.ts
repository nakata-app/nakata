// Run one chat prompt as a REAL svelka -p turn from the workbench chat pane.
// Same proven, no-shell spawn pattern as delegate.ts (argv, detached-safe,
// output captured to a file), but chat is a foreground exchange: the caller
// awaits completion and gets the assistant's reply text back. The heavy agent
// loop is NOT re-hosted inside the workbench; we drive the same user entrypoint
// the CLI uses, so behavior is identical to `svelka -p`.

import { spawn } from "node:child_process";

export interface ChatRunDeps {
	/** Spawn override for tests. */
	spawn?: typeof spawn;
	/** Entry module / binary override; defaults to the compiled binary or source. */
	entry?: string;
}

export interface ChatRunResult {
	ok: boolean;
	/** The assistant's stdout reply (trimmed), or an error description. */
	reply: string;
	exitCode: number | null;
}

function resolveEntry(): { cmd: string; prelude: string[] } {
	// In a compiled build SVELKA_ENTRY points at the binary; from source we run
	// bin/svelka.ts through the current runtime.
	const fromEnv = process.env.SVELKA_ENTRY;
	if (fromEnv) return { cmd: fromEnv, prelude: [] };
	const src = new URL("../../bin/svelka.ts", import.meta.url).pathname;
	return { cmd: process.execPath, prelude: [src] };
}

/**
 * Run `prompt` as a headless svelka turn in `cwd` and resolve with the reply.
 * Never throws: failures come back as { ok:false, reply:"<why>" } so the chat
 * pane can render an error bubble instead of crashing the TUI.
 */
export function runChatPrompt(
	cwd: string,
	prompt: string,
	deps: ChatRunDeps = {},
): Promise<ChatRunResult> {
	return new Promise((resolve) => {
		const text = prompt.trim();
		if (!text) {
			resolve({ ok: false, reply: "empty prompt", exitCode: null });
			return;
		}
		const spawnFn = deps.spawn ?? spawn;
		const { cmd, prelude } = deps.entry
			? { cmd: deps.entry, prelude: [] as string[] }
			: resolveEntry();
		let child: ReturnType<typeof spawn>;
		try {
			child = spawnFn(cmd, [...prelude, "-p", text], {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			resolve({ ok: false, reply: `failed to start: ${(err as Error).message}`, exitCode: null });
			return;
		}
		let out = "";
		let err = "";
		child.stdout?.on("data", (c: Buffer) => {
			out += c.toString();
		});
		child.stderr?.on("data", (c: Buffer) => {
			err += c.toString();
		});
		child.on("error", (e) => {
			resolve({ ok: false, reply: `spawn error: ${e.message}`, exitCode: null });
		});
		child.on("exit", (code) => {
			const reply = out.trim() || err.trim() || "(no output)";
			resolve({ ok: code === 0, reply, exitCode: code });
		});
	});
}
