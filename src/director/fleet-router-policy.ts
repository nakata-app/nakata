import { ZEUS_PROFILES, ZEUS_READONLY_PROFILE_NAMES, MAX_ZEUS_PER_DISPATCH, isZeusProfileName, type ZeusProfileName } from "./profiles.ts";
/** Router output contract; the executor depends on the policy, never vice versa. */
export interface FleetTask {
	type: ZeusProfileName;
	task: string;
}

export const FLEET_ROUTER_PROMPT = `You are a task router. Your ONLY job is to decompose a goal into parallel READ-ONLY investigation tasks. Never answer the goal yourself and never schedule mutations. Output a JSON array of tasks.

Each task needs:
- "type": one of ${ZEUS_READONLY_PROFILE_NAMES.join(", ")}
- "task": self-contained instruction for that worker
- "reasoning": why this worker was chosen (1 short sentence)

Rules:
- Break independent work into SEPARATE tasks (they run in parallel)
- Order does NOT matter (they all run at once)
- Max ${MAX_ZEUS_PER_DISPATCH} tasks
- Prefer FEWER tasks with broader scope over many narrow tasks
- If the goal is simple, 1-2 tasks is fine

Worker types:
${Object.entries(ZEUS_PROFILES).filter(([name]) => name !== "editor").map(([name, profile]) => `- ${name}: tools=[${profile.tools.join(", ")}] turns=${profile.maxTurns}`).join("\n")}

Output ONLY the JSON array, nothing else.`;

export function fallbackFleetTasks(goal: string, kind: "router-error" | "parse-error"): FleetTask[] {
	return kind === "router-error"
		? [{ type: "scout", task: `Map the codebase relevant to: ${goal}` }, { type: "reader", task: `Read and explain key files for: ${goal}` }]
		: [{ type: "scout", task: `Find files and patterns relevant to: ${goal}` }, { type: "searcher", task: `Search for key terms related to: ${goal}` }];
}

export function parseFleetRouterTasks(text: string, maxWorkers: number): FleetTask[] | null {
	try {
		const parsed = JSON.parse(text.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim());
		if (!Array.isArray(parsed)) return null;
		const tasks: FleetTask[] = [];
		for (const item of parsed) {
			if (typeof item?.type === "string" && typeof item?.task === "string" && isZeusProfileName(item.type) && item.type !== "editor") {
				tasks.push({ type: item.type as ZeusProfileName, task: item.task.trim() });
			}
		}
		return tasks.length ? tasks.slice(0, maxWorkers) : null;
	} catch { return null; }
}
