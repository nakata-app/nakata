// Svelka ScheduleWakeup tool, schedule when to resume work in /loop dynamic mode.
//
// The model calls this during a self-paced /loop to tell the TUI how long to
// wait before firing the next iteration. Without it, the TUI re-fires immediately
// after each turn. With it, the TUI waits delaySeconds before the next re-fire.
//
// TUI wiring: src/tui2/shared/index.tsx's maybeFireSelfPacedLoop() checks
// consumeWakeup() before re-firing. If a wakeup is pending, it sleeps that long.
// This file owns only the tool (write side). The TUI owns the consume side.
//
// Delay bounds: [60, 3600] seconds.
// If no /loop is active, the tool still writes to the store (no-op for the TUI).

import { scheduleWakeup } from "../tasks/wakeup-store.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const MIN_DELAY_S = 60;
const MAX_DELAY_S = 3600;

export const scheduleWakeupTool: Tool = {
	name: "ScheduleWakeup",
	description:
		"Schedule when to resume work in /loop dynamic mode. Call this during a " +
		"self-paced /loop iteration to tell the loop how long to wait before the " +
		"next re-fire (instead of firing immediately). delaySeconds is clamped to " +
		"[60, 3600]. Pass the same /loop prompt back via `prompt` so the next " +
		"iteration continues the task. `reason` is a short label shown to the user " +
		"(e.g. 'watching CI run', 'waiting for deploy').",
	inputSchema: {
		type: "object",
		properties: {
			delaySeconds: {
				type: "number",
				description: "Seconds to wait before the next loop iteration. Clamped to [60, 3600].",
			},
			prompt: {
				type: "string",
				description:
					"The loop prompt to re-fire after the delay. Pass the same prompt " +
					"verbatim so the next iteration continues the task.",
			},
			reason: {
				type: "string",
				description:
					"Short human-readable reason for the delay, shown to the user " +
					"(e.g. 'watching CI run', 'waiting for deploy', 'polling queue').",
			},
		},
		required: ["delaySeconds", "prompt", "reason"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const rawDelay = typeof input.delaySeconds === "number" ? input.delaySeconds : NaN;
		if (!Number.isFinite(rawDelay) || rawDelay < 0) {
			return {
				content: "delaySeconds must be a non-negative number",
				isError: true,
			};
		}
		const delayS = Math.max(MIN_DELAY_S, Math.min(MAX_DELAY_S, Math.round(rawDelay)));
		const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
		if (!prompt) {
			return { content: "prompt is required and must be a non-empty string", isError: true };
		}
		const reason = typeof input.reason === "string" ? input.reason.trim() : "";
		if (!reason) {
			return { content: "reason is required and must be a non-empty string", isError: true };
		}

		scheduleWakeup({ delayMs: delayS * 1000, prompt, reason });

		const clamped = delayS !== Math.round(rawDelay);
		const clampNote = clamped ? ` (clamped from ${Math.round(rawDelay)}s)` : "";
		return {
			content:
				`Wakeup scheduled: ${delayS}s${clampNote}\n` +
				`Reason: ${reason}\n` +
				`Next prompt: ${prompt.slice(0, 100)}${prompt.length > 100 ? "..." : ""}`,
			isError: false,
		};
	},
};
