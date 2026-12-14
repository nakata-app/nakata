import type { Tool } from "./types.ts";

function control(name: string, cancel: boolean): Tool {
	return { name, description: cancel ? "Cancel one swarm run and stop its workers. Completed results remain available." : "Read task states and bounded results for a swarm run owned by this conversation. Interrupted runs are not silently restarted.", readOnly: !cancel,
		inputSchema: { type: "object", properties: { runId: { type: "string", description: "Exact runId returned by SwarmStart in this conversation" } }, required: ["runId"], additionalProperties: false },
		async execute(input, ctx) {
			try {
				if (!ctx.swarmSessionId || typeof input.runId !== "string") throw new Error("Oturum ve runId gerekli");
				const { cancelSwarm, swarmStatus } = await import("../swarm/runtime.ts");
				const result = cancel ? await cancelSwarm(ctx.cwd, ctx.swarmSessionId, input.runId) : swarmStatus(ctx.cwd, ctx.swarmSessionId, input.runId);
				return { content: JSON.stringify(result) };
			} catch (error) { return { content: String(error), isError: true }; }
		},
	};
}
export const swarmStatusTool = control("SwarmStatus", false);
export const swarmCancelTool = control("SwarmCancel", true);


export const swarmResumeTool: Tool = {
	name: "SwarmResume",
	description:
		"Explicitly resume an interrupted durable swarm run owned by this conversation. " +
		"Read-only workers and verifier checks may be re-queued. A write worker that was " +
		"running at interruption blocks resume because partial mutation state is ambiguous; " +
		"inspect the tree and start a new verified run instead. Resume is never automatic.",
	readOnly: false,
	inputSchema: {
		type: "object",
		properties: {
			runId: {
				type: "string",
				description: "Exact interrupted runId returned by SwarmStart in this conversation",
			},
		},
		required: ["runId"],
		additionalProperties: false,
	},
	async execute(input, ctx) {
		try {
			if (!ctx.swarmSessionId || typeof input.runId !== "string") throw new Error("Oturum ve runId gerekli");
			const { resumeSwarm } = await import("../swarm/runtime.ts");
			const runId = resumeSwarm(ctx, input.runId);
			return {
				content: JSON.stringify({
					runId,
					status: "resumed",
					instruction: "Continue independent work; inspect SwarmStatus before concluding.",
				}),
			};
		} catch (error) {
			return { content: String(error), isError: true };
		}
	},
};
