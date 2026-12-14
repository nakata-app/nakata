// Svelka Monitor tool, runs a command on a fixed interval and reports changes.
// The call stays active until it finishes all runs, but process execution and
// interval waits are asynchronous so the TUI remains responsive. Use BashOutput +
// background bash for fire-and-forget long-running watchers; use this when the
// model wants to actively watch a command's output change over a few cycles.
//
// The call also honors ctx.backgroundSignal: when the TUI detaches the call
// (Ctrl+G) or a new user message is queued (submit-time auto-background), the
// loop finishes the current run, stops scheduling further runs and returns the
// partial log. A watch can therefore NEVER keep the engine's turn parked
// indefinitely or hold up a queued user message.

import { execFile } from "node:child_process";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const PER_RUN_TIMEOUT_MS = 10_000;

const sleepMs = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

function asInt(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.floor(value);
}

export const monitorTool: Tool = {
	name: "Monitor",
	description:
		"Run a shell command repeatedly on an interval and report when its output " +
		"changes. The call remains active until maxRuns is reached or stopWhen " +
		"matches. intervalSeconds 1-60 (default 5), maxRuns 1-20 (default 6), " +
		"optional stopWhen substring that ends polling early when seen in output.",
	inputSchema: {
		type: "object",
		properties: {
			command: { type: "string", minLength: 1, description: "Shell command to run each cycle" },
			intervalSeconds: {
				type: "number",
				description: "Seconds between runs, 1-60 (default 5)",
			},
			maxRuns: {
				type: "number",
				description: "How many times to run, 1-20 (default 6)",
			},
			stopWhen: {
				type: "string",
				description: "Stop early when this substring appears in the output",
			},
		},
		required: ["command"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const command = typeof input.command === "string" ? input.command.trim() : "";
		if (!command) {
			return { content: "command is required and must be non-empty", isError: true };
		}

		const intervalSeconds = asInt(input.intervalSeconds, 5);
		if (intervalSeconds < 1 || intervalSeconds > 60) {
			return { content: "intervalSeconds must be between 1 and 60", isError: true };
		}
		const maxRuns = asInt(input.maxRuns, 6);
		if (maxRuns < 1 || maxRuns > 20) {
			return { content: "maxRuns must be between 1 and 20", isError: true };
		}
		const stopWhen =
			typeof input.stopWhen === "string" && input.stopWhen.length > 0
				? input.stopWhen
				: null;

		const env = { ...process.env, ...ctx.env };
		const backgroundSignal = ctx.backgroundSignal;
		const lines: string[] = [];
		let prev: string | null = null;
		let changes = 0;
		let runs = 0;
		let stopped = false;

		const askDetach = () => backgroundSignal?.aborted === true;

		// Check once before any run: if the TUI already detached this call while
		// it sat in the queue (e.g. the user submitted a new message), return
		// immediately instead of scheduling even a single run.
		if (askDetach()) {
			return { content: "Monitor detached before the first run (background)." };
		}

		for (let i = 0; i < maxRuns; i++) {
			const res = await runCommand(command, ctx.cwd, env, ctx.signal, backgroundSignal);
			runs++;
			const out = ((res.stdout ?? "") + (res.stderr ?? "")).replace(/\s+$/, "");

			if (prev === null || out !== prev) {
				if (prev !== null) changes++;
				lines.push(`[Run ${runs}] ${out || "(empty)"}`);
			} else {
				lines.push(`[Run ${runs}] (no change)`);
			}
			prev = out;

			// Detach request beats the stopWhen match: a queued user message must
			// never wait out remaining runs, even if stopWhen would end soon.
			if (askDetach()) {
				stopped = true;
				lines.push(`[detached] ${runs} of ${maxRuns} runs done; remaining cancelled.`);
				break;
			}

			if (stopWhen && out.includes(stopWhen)) {
				stopped = true;
				lines.push(`[stop] matched "${stopWhen}"`);
				break;
			}

			// Only wait between runs, never after the final one.
			if (i < maxRuns - 1) await sleepMs(intervalSeconds * 1000);
		}

		const summary = stopped
			? `${runs} runs, ${changes} changes (stopped early).`
			: `${runs} runs, ${changes} changes.`;
		return { content: `${lines.join("\n")}\n${summary}` };
	},
};

function runCommand(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
	backgroundSignal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		// Combine the per-call cancel signal (Esc) and the detach signal so a
		// background request also interrupts an in-flight run instead of waiting
		// for its PER_RUN_TIMEOUT_MS to elapse.
		const combined =
			signal && backgroundSignal
				? AbortSignal.any([signal, backgroundSignal])
				: (signal ?? backgroundSignal);
		execFile(
			"sh",
			["-c", command],
			{
				cwd,
				env,
				encoding: "utf8",
				timeout: PER_RUN_TIMEOUT_MS,
				signal: combined,
			},
			(_error, stdout, stderr) => resolve({ stdout, stderr }),
		);
	});
}
