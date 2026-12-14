// Interactive TTY shell handoff (/terminal and !bang) extracted from
// src/tui2/entry.ts. Leaves alt-screen/raw/paste modes so the child owns the
// TTY, then restores every terminal mode and repaints on exit or spawn error.

import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

export interface DelegateTerminalDeps {
	enterSeq: string;
	exitSeq: string;
	pasteModeEnter: string;
	pasteModeExit: string;
	setTerminalSuspended: (suspended: boolean) => void;
	requestRender: () => void;
	/** Optional overrides for deterministic unit testing without spawning a real TTY shell. */
	env?: NodeJS.ProcessEnv;
	writeStdoutRaw?: (seq: string) => void;
	writeStderr?: (chunk: string) => void;
	setRawMode?: (raw: boolean) => void;
	pauseStdin?: () => void;
	resumeStdin?: () => void;
	spawnShell?: (
		cmd: string,
		args: string[],
	) => { on: (event: string, listener: (...args: unknown[]) => void) => unknown };
}

/**
 * Hand the TTY over to a real shell (interactive $SHELL or `/bin/zsh -c <cmd>`)
 * and restore TUI modes cleanly when the child exits or fails to spawn.
 */
export function delegateTerminalSession(
	command: string | undefined,
	deps: DelegateTerminalDeps,
): Promise<void> {
	const writeRaw =
		deps.writeStdoutRaw ??
		((seq: string) => {
			try {
				writeSync(process.stdout.fd, seq);
			} catch {
				process.stderr.write(seq);
			}
		});
	const writeStderr =
		deps.writeStderr ??
		((chunk: string) => {
			try {
				process.stderr.write(chunk);
			} catch {
				/* stderr unavailable */
			}
		});
	const setRawMode = deps.setRawMode ?? ((raw: boolean) => process.stdin.setRawMode(raw));
	const pauseStdin = deps.pauseStdin ?? (() => process.stdin.pause());
	const resumeStdin = deps.resumeStdin ?? (() => process.stdin.resume());
	const spawnShell =
		deps.spawnShell ?? ((cmd: string, args: string[]) => spawn(cmd, args, { stdio: "inherit" }));
	const env = deps.env ?? process.env;

	return new Promise<void>((resolve) => {
		deps.setTerminalSuspended(true);
		writeRaw(`${deps.exitSeq}${deps.pasteModeExit}`);
		setRawMode(false);
		pauseStdin();

		const trimmed = command?.trim();
		const cmd = trimmed ? "/bin/zsh" : env.SHELL || "/bin/zsh";
		const args = trimmed ? ["-c", trimmed] : ["-i"];
		const child = spawnShell(cmd, args);

		let exited = false;
		const finish = () => {
			if (exited) return;
			exited = true;
			writeRaw(`${deps.pasteModeEnter}${deps.enterSeq}`);
			setRawMode(true);
			resumeStdin();
			deps.setTerminalSuspended(false);
			deps.requestRender();
			resolve();
		};
		child.on("exit", finish);
		child.on("error", () => {
			writeStderr(`\n[terminal] failed to spawn shell: ${cmd}\n`);
			finish();
		});
	});
}
