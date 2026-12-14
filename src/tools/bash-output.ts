// BashOutput tool, poll output from a background process started by Bash
// with run_in_background:true.
//
// readOnly:true because it only reads internal registry state; no FS writes.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { getOutput } from "./bg-process.ts";

const INPUT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		bash_id: {
			type: "string",
			description: "The background process id returned by the Bash tool.",
		},
		since: {
			type: ["string", "number"],
			description:
				"Opaque cursor from a previous BashOutput call (e.g. '120:30'). Pass " +
				"the returned cursor value to receive only new output (incremental " +
				"poll). Omit or set to 0 to receive all output from the start.",
		},
		wait_seconds: {
			type: "number",
			description:
				"While the process is still running, wait inside this tool call for up to " +
				"this many seconds before returning status/output. Default: 0 (non-blocking), range: 0-60. " +
				"New user messages interrupt an explicit wait without stopping the process.",
		},
	},
	required: ["bash_id"],
	additionalProperties: false,
};

export const bashOutputTool: Tool = {
	name: "BashOutput",
	description:
		"Read stdout/stderr from a background process started by the Bash tool " +
		"with run_in_background:true. Returns current status (running or exit " +
		"code) and any output produced since the last poll. Pass the returned " +
		"cursor as `since` on subsequent calls to receive only new output. " +
		"By default BashOutput returns immediately, so a running build never parks " +
		"the chat turn. Explicit wait_seconds (up to 60) is supported and gets " +
		"interrupted by new user messages. Never repeatedly poll an unfinished process: do independent work or answer; TUI reports its completion.",
	inputSchema: INPUT_SCHEMA,
	readOnly: true,
	concurrencySafe: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		// Accept a single trailing sentence punctuation character when a model
		// copied the ID from a status sentence ("bg_0000."). Do not weaken
		// validation for arbitrary/non-registry IDs.
		const rawId = typeof input.bash_id === "string" ? input.bash_id.trim() : "";
		const bash_id = /^bg_[a-z0-9]+[.,;:]$/i.test(rawId) ? rawId.slice(0, -1) : rawId;
		if (!bash_id) {
			return { content: "bash_id is required.", isError: true };
		}

		// `since` is an opaque cursor "<stdoutOffset>:<stderrOffset>" returned by a
		// prior poll. A bare number (or "0") means start-from-zero for both streams.
		// The two streams need independent offsets, a single shared cursor dropped
		// the shorter stream's later output.
		let sinceStdout = 0;
		let sinceStderr = 0;
		const rawSince = input.since;
		if (typeof rawSince === "number" && rawSince >= 0) {
			sinceStdout = sinceStderr = Math.floor(rawSince);
		} else if (typeof rawSince === "string") {
			const [a, b] = rawSince.split(":");
			const na = Number.parseInt(a ?? "", 10);
			const nb = Number.parseInt(b ?? "", 10);
			if (Number.isFinite(na) && na >= 0) sinceStdout = na;
			if (Number.isFinite(nb) && nb >= 0) sinceStderr = nb;
		}

		const rawWait = input.wait_seconds;
		const waitSeconds =
			rawWait === undefined
				? 0
				: typeof rawWait === "number" && Number.isFinite(rawWait)
					? Math.max(0, Math.min(60, rawWait))
					: 0;

		let result = getOutput(bash_id, { sinceStdout, sinceStderr });
		if (!result) {
			return {
				content: `Unknown background process id: ${bash_id}`,
				isError: true,
			};
		}

		// Default: immediate snapshot. Explicit waits are cooperative: a queued
		// user prompt releases this tool at the next tick without killing the job.
		if (result.running && waitSeconds > 0) {
			const deadline = Date.now() + waitSeconds * 1000;
			while (result.running && Date.now() < deadline && !ctx.signal?.aborted && !ctx.steeringSignal?.aborted) {
				const remaining = deadline - Date.now();
				await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
				const next = getOutput(bash_id, { sinceStdout, sinceStderr });
				if (!next) break;
				result = next;
			}
		}

		// Format a human+model-readable status line.
		const statusLine = result.running
			? "Status: running"
			: result.exitSignal !== null
				? `Status: killed (${result.exitSignal})`
				: result.exitCode === null
					? "Status: exited (spawn error)"
					: `Status: exited (code ${result.exitCode})`;

		const cursor = `${result.stdoutCursor}:${result.stderrCursor}`;
		const parts: string[] = [statusLine, `cursor: ${cursor}`];

		if (result.stdout) {
			parts.push(
				`--- stdout (since ${sinceStdout}) ---`,
				result.stdout,
			);
		}
		if (result.stderr) {
			parts.push(
				`--- stderr (since ${sinceStderr}) ---`,
				result.stderr,
			);
		}
		if (!result.stdout && !result.stderr) {
			const elapsedSec = Math.round((result.elapsedMs ?? 0) / 1000);
			parts.push(
				result.running
					? `(still running in background for ${elapsedSec}s; DO NOT repeatedly poll with wait_seconds=0; either pass wait_seconds=30 once, continue independent work, or end your turn — the TUI notifies you automatically when it finishes)`
					: "(no new output)",
			);
		}

		return { content: parts.join("\n") };
	},
};
