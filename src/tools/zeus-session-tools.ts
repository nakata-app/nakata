// Zeus session tools. A Zeus dispatch is a first-class session: ZeusStatus
// shows workers, tool activity summaries, results and errors while RUNNING or
// after completion, without injecting full history into the parent model
// context (parent consumes only the synthesized report). ZeusJoin awaits a
// background session started with Zeus background=true (DISPATCH EARLY, JOIN
// LATE). ZeusCancel stops one session without touching the parent turn or
// sibling sessions. Viewing never pauses execution.

import type { Tool } from "./types.ts";
import type { getSession } from "../director/swarm-session.ts";

function boundSessionView(s: NonNullable<ReturnType<typeof getSession>>) {
	const elapsed = ((s.completedAt ?? Date.now()) - s.createdAt) / 1000;
	return {
		sessionId: s.id,
		kind: s.kind,
		status: s.status,
		workers: s.workers.map((w) => ({
			index: w.index,
			type: w.type,
			task: w.task,
			state: w.state,
			elapsedMs: (w.completedAt ?? Date.now()) - w.startedAt,
			summary: w.summary ?? null,
			confidence: w.confidence ?? null,
			tokens: w.tokens ?? null,
			error: w.error ?? null,
		})),
		events: s.events.slice(-50),
		errors: s.errors,
		elapsedSec: Math.round(elapsed),
		// Bounded: full report stays in the session; Status returns a preview
		// so routine inspection does not bloat parent context.
		reportPreview: s.report ? s.report.slice(0, 2000) : null,
	};
}

export const zeusStatusTool: Tool = {
	name: "ZeusStatus",
	description:
		"Inspect a Zeus session: worker states, summaries, errors, bounded report preview. Works while RUNNING or after completion. Pass no sessionId to list recent sessions.",
	inputSchema: {
		type: "object",
		properties: {
			sessionId: {
				type: "string",
				description: "Zeus session id from a Zeus dispatch. Omit to list recent sessions.",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	async execute(input) {
		const { getSession, listSessions } = await import("../director/swarm-session.ts");
		const id = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
		if (!id) {
			const all = listSessions("zeus").map((s) => ({
				sessionId: s.id,
				status: s.status,
				total: s.total,
				done: s.workers.filter((w) => w.state !== "running").length,
				elapsedSec: Math.round(((s.completedAt ?? Date.now()) - s.createdAt) / 1000),
			}));
			return { content: JSON.stringify({ sessions: all }) };
		}
		const s = getSession(id);
		if (!s || s.kind !== "zeus") return { content: `unknown zeus session ${id}`, isError: true };
		return { content: JSON.stringify(boundSessionView(s)) };
	},
};

export const zeusJoinTool: Tool = {
	name: "ZeusJoin",
	description:
		"Join a background Zeus session (started with Zeus background=true): wait for its workers and return the synthesized report. Call only when the next step genuinely needs the results; otherwise keep working.",
	inputSchema: {
		type: "object",
		properties: {
			sessionId: {
				type: "string",
				description: "Zeus session id returned by a background Zeus dispatch.",
			},
		},
		required: ["sessionId"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(input, ctx) {
		const id = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
		if (!id) return { content: "sessionId is required", isError: true };
		try {
			if (ctx.joinZeus) return await ctx.joinZeus(id);
			const { joinZeusBackground } = await import("../director/zeus.ts");
			return await joinZeusBackground(id);
		} catch (error) {
			return { content: String(error), isError: true };
		}
	},
};

export const zeusCancelTool: Tool = {
	name: "ZeusCancel",
	description:
		"Cancel one Zeus session and stop its workers. Idempotent: safe to repeat, a no-op on completed sessions, never touches the parent turn or other sessions.",
	inputSchema: {
		type: "object",
		properties: {
			sessionId: {
				type: "string",
				description: "Zeus session id to cancel.",
			},
		},
		required: ["sessionId"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(input) {
		const id = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
		if (!id) return { content: "sessionId is required", isError: true };
		const { cancelZeusSession } = await import("../director/zeus.ts");
		const r = cancelZeusSession(id);
		return { content: r.reason, isError: !r.cancelled };
	},
};
