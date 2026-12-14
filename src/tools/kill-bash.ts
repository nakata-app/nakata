// KillBash tool, terminate a background process by id.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { kill } from "./bg-process.ts";

// Signals the model may request. kill() forwards this to the OS via a
// process-group signal; restrict to a sane set so a typo can't reach
// process.kill() (which would no-op inside kill()'s try/catch yet still report
// success). Default SIGTERM matches the prior behavior.
const VALID_SIGNALS = new Set([
	"SIGTERM",
	"SIGKILL",
	"SIGINT",
	"SIGHUP",
	"SIGQUIT",
	"SIGUSR1",
	"SIGUSR2",
]);

const INPUT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		bash_id: {
			type: "string",
			description:
				"The background process id to terminate (returned by the Bash tool "	+
				"when run_in_background is true).",
		},
		signal: {
			type: "string",
			description:
				"POSIX signal to send (default SIGTERM). Use SIGKILL to force-kill a " +
				"process that ignores SIGTERM. One of: SIGTERM, SIGKILL, SIGINT, " +
				"SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2.",
		},
	},
	required: ["bash_id"],
	additionalProperties: false,
};

export const killBashTool: Tool = {
	name: "KillBash",
	description:
		"Send a signal (default SIGTERM) to a running background process started " +
		"by the Bash tool with run_in_background:true. Pass signal:\"SIGKILL\" to " +
		"force-kill a process that ignores SIGTERM. Returns an error if the id is " +
		"unknown or the process is already dead.",
	inputSchema: INPUT_SCHEMA,
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const bash_id =
			typeof input.bash_id === "string" ? input.bash_id.trim() : "";
		if (!bash_id) {
			return { content: "bash_id is required.", isError: true };
		}

		// Default SIGTERM; normalize and validate any caller-supplied signal so a
		// typo is rejected loudly instead of no-oping inside kill()'s try/catch.
		let signal: NodeJS.Signals = "SIGTERM";
		if (input.signal !== undefined) {
			const s =
				typeof input.signal === "string"
					? input.signal.trim().toUpperCase()
					: "";
			if (!VALID_SIGNALS.has(s)) {
				return {
					content:
						`Invalid signal "${String(input.signal)}". ` +
						`Use one of: ${[...VALID_SIGNALS].join(", ")}.`,
					isError: true,
				};
			}
			signal = s as NodeJS.Signals;
		}

		const ok = kill(bash_id, signal);
		if (!ok) {
			return {
				content:
					`Cannot kill "${bash_id}": unknown id or process already dead.`,
				isError: true,
			};
		}

		return {
			content: `Background process "${bash_id}" sent ${signal}.`,
		};
	},
};
