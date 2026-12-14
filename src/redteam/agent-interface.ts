// Agent-to-engine and director-to-engine interfaces. Agents submit
// single-plugin tasks; the Director fans assignments out with bounded
// concurrency and synthesizes the merged report.

import type { AuditTrail } from "./audit.ts";
import type { TestEngine } from "./engine.ts";
import { FindingsStore } from "./findings.ts";
import type { FixtureTarget, NormalizedFinding, ResourceLimits } from "./types.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { crossCheck } from "./verify.ts";

export interface AgentTask {
	taskId: string;
	agentId: string;
	pluginId: string;
	fixture: FixtureTarget;
}

export interface AgentTaskResult {
	taskId: string;
	agentId: string;
	findings: NormalizedFinding[];
	timedOut: boolean;
	error?: string;
}

export async function submitAgentTask(
	engine: TestEngine,
	audit: AuditTrail,
	runId: string,
	task: AgentTask,
	limits: ResourceLimits = DEFAULT_LIMITS,
): Promise<AgentTaskResult> {
	audit.append(runId, task.agentId, "task:assigned", {
		taskId: task.taskId,
		pluginId: task.pluginId,
	});
	try {
		const report = await engine.run(
			`${runId}:${task.taskId}`,
			task.fixture,
			[task.pluginId],
			limits,
		);
		audit.append(runId, task.agentId, "task:reported", {
			taskId: task.taskId,
			findings: report.findings.length,
		});
		return {
			taskId: task.taskId,
			agentId: task.agentId,
			findings: report.findings,
			timedOut: report.timedOut.length > 0,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		audit.append(runId, task.agentId, "task:dropped", { taskId: task.taskId });
		return {
			taskId: task.taskId,
			agentId: task.agentId,
			findings: [],
			timedOut: false,
			error: message,
		};
	}
}

export interface DirectorAssignment {
	agentId: string;
	pluginId: string;
	fixture: FixtureTarget;
	/** Caller-provided stable id; defaults to per-wave T-NNN sequence. */
	taskId?: string;
}

export interface DirectorReport {
	runId: string;
	results: AgentTaskResult[];
	store: FindingsStore;
	confirmed: NormalizedFinding[];
}

/** Run assignments with a fixed worker pool (default 5 concurrent). */
export async function runDirectorWave(
	engine: TestEngine,
	audit: AuditTrail,
	runId: string,
	assignments: DirectorAssignment[],
	opts: { concurrency?: number; limits?: ResourceLimits } = {},
): Promise<DirectorReport> {
	const concurrency = opts.concurrency ?? 5;
	const limits = opts.limits ?? DEFAULT_LIMITS;
	audit.append(runId, "Director", "wave:assign", {
		assignments: assignments.length,
		concurrency,
	});
	const store = new FindingsStore();
	const results: AgentTaskResult[] = new Array(assignments.length);
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (cursor < assignments.length) {
			const index = cursor++;
			const assignment = assignments[index];
			results[index] = await submitAgentTask(engine, audit, runId, {
				...assignment,
				taskId: assignment.taskId ?? `T-${String(index + 1).padStart(3, "0")}`,
			}, limits);
			store.addMany(results[index].findings);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(concurrency, assignments.length) }, () => worker()),
	);
	// Director-level confirmation: re-run cross-check over the UNION of all
	// agent findings so two independent sources confirm each other. Per-agent
	// results keep their single-source view; the store holds the merged truth.
	const union: NormalizedFinding[] = results.flatMap((r) => r?.findings ?? []);
	store.addMany(crossCheck(union));
	audit.append(runId, "Director", "wave:collected", {
		findings: store.size,
		confirmed: store.confirmed().length,
	});
	return { runId, results, store, confirmed: store.confirmed() };
}
