// Red Team model tools: the existing autonomous security-campaign runtime
// as a first-class, model-callable capability. RedTeamStart launches a
// background campaign against an explicitly supplied LAB target and returns
// a session handle immediately; RedTeamStatus inspects progress or the
// bounded verdict; RedTeamCancel stops one campaign.
//
// Safety is structural, not advisory:
// - Target scope is enforced by the SAME checkUrl boundary standalone
//   campaigns use: http:, loopback host, explicit port. Anything else is a
//   hard error before anything runs.
// - Execution flows through runAutonomousCampaign with its adapters,
//   sandbox, evidence verification, cleanup and reset untouched.
// - REDTEAM_KILL_SWITCH keeps working (checkUrl refuses while engaged).
// - These tools are excluded from sub-agent and Zeus surfaces, so delegated
//   workers can never inherit campaign privileges.

import type { Tool, ToolContext } from "./types.ts";

function redteamSession(ctx: ToolContext): string | undefined {
	return ctx.swarmSessionId ?? ctx.taskSessionId;
}

export const redTeamStartTool: Tool = {
	name: "RedTeamStart",
	description:
		"Start an authorized security campaign against an explicitly supplied LAB target (loopback http URL only) and return a session handle immediately. Use only when the user asked for security testing of their own lab service, or the task is verifying a local service's defenses. The campaign runs in the background: continue independent work, then RedTeamStatus when the result is needed. Non-loopback, non-http, or kill-switched targets are refused. Never point this at third-party or production systems.",
	inputSchema: {
		type: "object",
		properties: {
			target: {
				type: "string",
				description: "Lab target base URL, e.g. http://127.0.0.1:8099. Loopback only.",
			},
			goal: {
				type: "string",
				description: "Optional scoping note recorded with the run (e.g. focus on auth). Does not widen scope.",
			},
		},
		required: ["target"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(input, ctx) {
		const target = typeof input.target === "string" ? input.target.trim() : "";
		if (!target) return { content: "target is required", isError: true };
		const goal = typeof input.goal === "string" ? input.goal : undefined;
		try {
			const { startRedTeamRun } = await import("../redteam/campaign-runs.ts");
			const handle = startRedTeamRun({
				cwd: ctx.cwd,
				target,
				...(goal ? { goal } : {}),
				parentSessionId: redteamSession(ctx),
				signal: ctx.signal,
			});
			return {
				content: JSON.stringify({
					sessionId: handle.sessionId,
					status: "started",
					target: handle.target,
					instruction: "Campaign running in background. Continue independent work; RedTeamStatus shows progress and the verified result. RedTeamCancel stops it.",
				}),
			};
		} catch (error) {
			return { content: error instanceof Error ? error.message : String(error), isError: true };
		}
	},
};

export const redTeamStatusTool: Tool = {
	name: "RedTeamStatus",
	description:
		"Inspect a Red Team campaign: progress while running (steps, last stage, attempts), or the bounded verified result when done (confirmed findings, verification, cleanup). Full history stays in the run directory and inspector.",
	inputSchema: {
		type: "object",
		properties: {
			sessionId: {
				type: "string",
				description: "Session id returned by RedTeamStart.",
			},
		},
		required: ["sessionId"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	async execute(input) {
		const id = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
		if (!id) return { content: "sessionId is required", isError: true };
		try {
			const { redTeamStatus } = await import("../redteam/campaign-runs.ts");
			return { content: JSON.stringify(redTeamStatus(id)) };
		} catch (error) {
			return { content: error instanceof Error ? error.message : String(error), isError: true };
		}
	},
};

export const redTeamCancelTool: Tool = {
	name: "RedTeamCancel",
	description:
		"Cancel one Red Team campaign. Cooperative: the run stops at the next hypothesis boundary and still runs cleanup. Idempotent, never touches the parent turn, sibling sessions, or the global kill switch.",
	inputSchema: {
		type: "object",
		properties: {
			sessionId: {
				type: "string",
				description: "Session id returned by RedTeamStart.",
			},
		},
		required: ["sessionId"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(input) {
		const id = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
		if (!id) return { content: "sessionId is required", isError: true };
		const { cancelRedTeamRun } = await import("../redteam/campaign-runs.ts");
		const r = cancelRedTeamRun(id);
		return { content: r.reason, isError: !r.cancelled };
	},
};
