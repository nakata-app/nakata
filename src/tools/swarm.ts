import type { Tool } from "./types.ts";
import type { StartSwarmOptions, SwarmTask } from "../swarm/runtime.ts";

export const MAX_SWARM_TASKS = 1000;

export const swarmStartTool: Tool = {
	name: "SwarmStart",
	description: "Start 2–1000 self-contained tasks as an adaptive DAG and return a durable runId immediately. Use Agent for one task; do small work directly. Include context and a verifiable success condition in every task. dependsOn may reference earlier task indexes. Read-only discovery runs in bounded parallel; writes receive an independent mutation-disabled verifier. Set isolation='worktree' (or NAKATA_SWARM_WORKTREE=1) in a git repository (passing cwd if the target repo differs from session cwd) so write tasks execute, verify, and merge in parallel without clobbering each other. Runtime deduplicates exact independent work and enforces capacity. Inspect SwarmStatus before claiming completion.",
	readOnly: false,
	inputSchema: { type: "object", properties: { cwd: { type: "string", description: "Optional repository or working directory path for task execution when the session started outside the target project" }, isolation: { type: "string", enum: ["inline", "worktree"], description: "Optional execution isolation: 'inline' serializes writes in the target cwd; 'worktree' runs each write task + verifier in its own git worktree in parallel and merges verified branches back." }, tasks: { type: "array", description: "Independent tasks to execute as one tracked group", minItems: 2, maxItems: 1000, items: { type: "object", properties: { title: { type: "string", description: "Short task label" }, prompt: { type: "string", description: "Complete task, context, scope and expected output. Workers do not see the parent conversation." }, success: { type: "string", description: "Observable success condition and required evidence" }, readOnly: { type: "boolean", description: "True restricts the worker to local file inspection; false allows changes under existing permissions", default: true }, dependsOn: { type: "array", description: "Optional zero-based indexes of earlier tasks that must complete first", items: { type: "integer", minimum: 0 }, uniqueItems: true, maxItems: 1000 } }, required: ["title", "prompt", "success"], additionalProperties: false } } }, required: ["tasks"], additionalProperties: false },
	async execute(input, ctx) {
		try {
			if (!Array.isArray(input.tasks) || input.tasks.length < 2 || input.tasks.length > MAX_SWARM_TASKS) throw new Error("2–1000 independent tasks are required");
			const isolation = input.isolation;
			if (isolation !== undefined && isolation !== "inline" && isolation !== "worktree") {
				throw new Error("isolation must be 'inline' or 'worktree'");
			}
			const cwd = input.cwd;
			if (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim())) {
				throw new Error("cwd must be a non-empty string");
			}
			const tasks: SwarmTask[] = input.tasks.map(raw => {
				if (!raw || typeof raw !== "object") throw new Error("Invalid task");
				const t = raw as Record<string, unknown>;
				for (const field of ["title", "prompt", "success"]) if (typeof t[field] !== "string" || !(t[field] as string).trim() || (t[field] as string).length > 16000) throw new Error(`Invalid ${field}`);
				if (t.readOnly !== undefined && typeof t.readOnly !== "boolean") throw new Error("readOnly must be a boolean");
				if (t.dependsOn !== undefined && (!Array.isArray(t.dependsOn) || t.dependsOn.some(v => !Number.isInteger(v) || (v as number) < 0))) throw new Error("dependsOn must contain non-negative integer task indexes");
				return { title: (t.title as string).slice(0, 160), prompt: t.prompt as string, success: t.success as string, readOnly: t.readOnly !== false, ...(Array.isArray(t.dependsOn) ? { dependsOn: t.dependsOn as number[] } : {}) };
			});
			const { startSwarm, swarmStatus } = await import("../swarm/runtime.ts");
			const opts: StartSwarmOptions = { ...(isolation ? { isolation } : {}), ...(cwd ? { cwd: cwd.trim() } : {}) };
			const runId = startSwarm(ctx, tasks, Object.keys(opts).length > 0 ? opts : undefined);
			const status = swarmStatus(ctx.cwd, ctx.swarmSessionId!, runId);
			return {
				content: JSON.stringify({
					runId,
					status: "started",
					...(status.isolation ? { isolation: status.isolation } : {}),
					...(status.cwd ? { cwd: status.cwd } : {}),
					tasks: status.tasks.length,
					submittedTasks: tasks.length,
					intelligence: status.intelligence,
					instruction: "Continue independent work. Completion notices arrive automatically; inspect SwarmStatus before concluding.",
				}),
			};
		} catch (error) { return { content: String(error), isError: true }; }
	},
};
