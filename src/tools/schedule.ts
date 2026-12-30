// Nakata Schedule tool: in-session reactive one-shot timers and 5-field crons.
//
// Unlike CronCreate (which installs a separate OS-level headless `nakata -p` job),
// Schedule wakes THIS live interactive conversation with its full context when due.
// End your turn after scheduling to wait reactively; never poll with shell `sleep`.

import {
	compactPromptText,
	formatCountdown,
	formatScheduleCadence,
} from "../tasks/schedule-summary.ts";
import {
	cancelSessionSchedule,
	clearAllSchedules,
	createSessionSchedule,
	formatLocalClock,
	hasScheduleFireListener,
	listSessionSchedules,
	type SessionScheduleSnapshot,
} from "../tasks/session-scheduler.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const MAX_PROMPT_CHARS = 20_000;

function describeSchedule(s: SessionScheduleSnapshot, nowMs = Date.now()): string {
	const remaining = formatCountdown(Math.max(0, s.nextFireAt - nowMs));
	const at = formatLocalClock(s.nextFireAt);
	const cadence = formatScheduleCadence({
		cronExpression: s.cronExpression,
		durationSeconds: s.durationSeconds,
	});
	const spec =
		s.kind === "cron"
			? `${cadence}${s.maxIterations ? ` · max ${s.maxIterations}, fired ${s.fireCount}` : ` · fired ${s.fireCount}`}`
			: `${cadence}${s.cancelOnActivity ? " · cancel-on-activity" : ""}`;
	const shortPrompt = compactPromptText(s.prompt, 240);
	return `• ${s.id}  [${spec}]  next in ${remaining} (${at})\n    prompt: ${shortPrompt}`;
}

export const scheduleTool: Tool = {
	name: "Schedule",
	description:
		"Schedule, list, or cancel in-session timers and recurring 5-field cron wakeups that " +
		"notify THIS live conversation via prompt. Returns immediately; end your turn to wait " +
		"for the wakeup instead of polling with shell sleep. Use durationSeconds for a one-shot " +
		"timer or cronExpression (e.g. '*/5 * * * *') for a recurring check (mutually exclusive). " +
		"Session-scoped (auto-cleared on exit); use CronCreate for persistent OS jobs that must " +
		"outlive this session.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["create", "list", "cancel"],
				description: "create (default), list active schedules, or cancel by id (or 'all').",
			},
			id: {
				type: "string",
				description: "Schedule id to cancel (or 'all'), or optional custom label on create.",
			},
			durationSeconds: {
				type: "number",
				description: "One-shot timer delay in seconds (1-86400). Mutually exclusive with cronExpression.",
			},
			cronExpression: {
				type: "string",
				description: "Standard 5-field cron expression (e.g. '*/5 * * * *'). Mutually exclusive with durationSeconds.",
			},
			prompt: {
				type: "string",
				description: "Instruction delivered back into this session when the schedule fires (required for create).",
			},
			maxIterations: {
				type: "number",
				description: "Cron only: maximum number of triggers before stopping automatically.",
			},
			exactTiming: {
				type: "boolean",
				description: "Cron only: set true only when exact wall-clock timing without jitter is required.",
			},
			cancelOnActivity: {
				type: "boolean",
				description: "Timer only: cancel early if a user, peer, or background message arrives first.",
			},
		},
		additionalProperties: false,
	},
	readOnly: false,

	async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResultData> {
		const rawAction = typeof input.action === "string" ? input.action.trim().toLowerCase() : "create";

		if (rawAction === "list") {
			const active = listSessionSchedules();
			if (active.length === 0) {
				return { content: "No active session schedules." };
			}
			const nowMs = Date.now();
			return {
				content:
					`${active.length} active session schedule(s):\n\n` +
					active.map((s) => describeSchedule(s, nowMs)).join("\n"),
			};
		}

		if (rawAction === "cancel") {
			const id = typeof input.id === "string" ? input.id.trim() : "";
			if (!id) {
				return {
					content: 'id is required for action="cancel" (pass a schedule id from action="list", or "all").',
					isError: true,
				};
			}
			if (id.toLowerCase() === "all") {
				const n = clearAllSchedules();
				return {
					content: n > 0 ? `Cancelled all ${n} active session schedule(s).` : "No active session schedules to cancel.",
				};
			}
			const removed = cancelSessionSchedule(id);
			if (!removed) {
				return {
					content: `No active session schedule named "${id}". Call Schedule({ action: "list" }) to inspect active schedules.`,
					isError: true,
				};
			}
			return { content: `Cancelled session schedule "${removed.id}".` };
		}

		if (rawAction !== "create") {
			return { content: `Invalid action "${rawAction}". Expected "create", "list", or "cancel".`, isError: true };
		}

		if (!hasScheduleFireListener()) {
			return {
				content:
					"Schedule requires an active interactive session listener (not available in single-shot headless -p mode). " +
					"Use CronCreate for persistent OS-level recurring jobs.",
				isError: true,
			};
		}

		const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
		if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
			return {
				content: `prompt is required and must be 1-${MAX_PROMPT_CHARS} characters.`,
				isError: true,
			};
		}

		const res = createSessionSchedule({
			id: typeof input.id === "string" ? input.id : undefined,
			durationSeconds: typeof input.durationSeconds === "number" ? input.durationSeconds : undefined,
			cronExpression: typeof input.cronExpression === "string" ? input.cronExpression : undefined,
			prompt,
			maxIterations: typeof input.maxIterations === "number" ? input.maxIterations : undefined,
			exactTiming: input.exactTiming === true,
			cancelOnActivity: input.cancelOnActivity === true,
		});

		if (!res.ok) {
			return { content: res.error, isError: true };
		}

		const s = res.schedule;
		const rem = formatCountdown(Math.max(0, s.nextFireAt - Date.now()));
		const cadence = formatScheduleCadence({
			cronExpression: s.cronExpression,
			durationSeconds: s.durationSeconds,
		});
		return {
			content:
				`Scheduled ${s.kind} "${s.id}" (${cadence}) — next in ${rem} (${formatLocalClock(s.nextFireAt)}).\n` +
				`${describeSchedule(s)}\n` +
				`End your turn to wait for the wakeup; inspect with /cron or cancel with Schedule({ action: "cancel", id: "${s.id}" }).`,
		};
	},
};
