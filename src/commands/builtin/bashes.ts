import type { LocalCommand } from "../types.ts";
import { listBackground } from "../../tools/bg-process.ts";

/**
 * /bashes, list background bash processes (started via Bash run_in_background:true)
 * and their status. The Bash tool can spawn background
 * processes and BashOutput/KillBash act on them, but there was no command to SEE
 * what is running. Read-only.
 */
export const bashesCommand: LocalCommand = {
	type: "local",
	name: "bashes",
	description: "List background bash processes (run_in_background) and their status.",
	async execute() {
		const procs = listBackground();
		if (procs.length === 0) {
			return {
				content:
					"No background processes. Start one with Bash(run_in_background:true), " +
					"then poll it with BashOutput or stop it with KillBash.",
			};
		}
		const lines = [`Background processes (${procs.length}):`];
		for (const p of procs) {
			const status = p.running
				? "running"
				: p.exitCode === null
					? "exited (signal/spawn error)"
					: `exited (code ${p.exitCode})`;
			const cmd =
				p.command.length > 60 ? `${p.command.slice(0, 57)}...` : p.command;
			lines.push(`  ${p.id}  [${status}]  ${cmd}`);
		}
		lines.push("", "Poll with BashOutput(bash_id) or stop with KillBash(bash_id).");
		return { content: lines.join("\n") };
	},
};
