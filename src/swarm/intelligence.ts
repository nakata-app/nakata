/**
 * Deterministic intelligence policy for swarm fan-out.
 *
 * Keep this module pure: the director can explain the decision, tests can lock it,
 * and models cannot raise process-wide concurrency limits.
 */
import { planOrganization, type OrganizationOutcome, type OrganizationPlan } from "./organization-policy.ts";

export type SwarmComplexity = "simple" | "moderate" | "complex" | "extreme";

export interface SwarmIntelligenceInput {
	taskCount: number;
	writeTaskCount: number;
	requestedWorkers?: number;
	maxConcurrency: number;
	taskClass?: string;
	organizationHistory?: readonly OrganizationOutcome[];
	fullySequential?: boolean;
	independentTasks?: boolean;
	/** True when each write task runs in its own isolated git worktree, allowing parallel writers. */
	parallelWrites?: boolean;
}

export interface SwarmIntelligencePlan {
	complexity: SwarmComplexity;
	workerCount: number;
	readOnlyWorkers: number;
	/** Tasks that require exclusive execution (mutations and verifier Bash). */
	writeWorkers: number;
	reasons: string[];
	/** Learned/self-organizing collaboration shape. Runtime safety caps still win. */
	organization?: OrganizationPlan;
	/** Dependency-free task shape may use full execution fan-out even when collaboration is staged. */
	independentTasks?: boolean;
	/** True when isolated git worktrees allow concurrent coding writers. */
	parallelWrites?: boolean;
}

function band(taskCount: number): SwarmComplexity {
	if (taskCount <= 1) return "simple";
	if (taskCount <= 3) return "moderate";
	if (taskCount <= 8) return "complex";
	return "extreme";
}

export function isFullySequentialDag(tasks: readonly { dependsOn?: number[] }[]): boolean {
	if (tasks.length <= 1) return true;
	return tasks.every((task, index) => index === 0 || (task.dependsOn?.length === 1 && task.dependsOn[0] === index - 1));
}

export function isFullySequentialDependencyGraph(nodes: readonly { id: number; dependencyIds: readonly number[] }[]): boolean {
	if (nodes.length <= 1) return true;
	const remaining = new Set(nodes.map(node => node.id));
	return nodes.every((node, index) => {
		const deps = node.dependencyIds.filter(id => remaining.has(id));
		return index === 0 ? deps.length === 0 : deps.length === 1 && deps[0] === nodes[index - 1]!.id;
	});
}

/**
 * Choose the smallest useful fan-out rather than blindly filling every slot.
 * Write work stays serialized by runtime.ts; extra workers are useful only for
 * independent read-only discovery.
 */
export function planSwarmIntelligence(input: SwarmIntelligenceInput): SwarmIntelligencePlan {
	if (!Number.isInteger(input.taskCount) || input.taskCount < 1) throw new Error("taskCount must be a positive integer");
	if (!Number.isInteger(input.writeTaskCount) || input.writeTaskCount < 0 || input.writeTaskCount > input.taskCount) throw new Error("writeTaskCount is invalid");
	if (!Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1) throw new Error("maxConcurrency must be a positive integer");
	if (input.requestedWorkers !== undefined && (!Number.isInteger(input.requestedWorkers) || input.requestedWorkers < 1)) throw new Error("requestedWorkers must be a positive integer");

	const readOnlyWorkers = input.taskCount - input.writeTaskCount;
	const usefulParallelism = input.parallelWrites
		? input.taskCount
		: Math.max(input.writeTaskCount > 0 ? 1 : 0, readOnlyWorkers);
	const requested = input.requestedWorkers ?? usefulParallelism;
	const workerCount = input.fullySequential ? 1 : Math.max(1, Math.min(input.taskCount, input.maxConcurrency, usefulParallelism, requested));
	const complexity = band(input.taskCount);
	const reasons = [
		...(input.fullySequential ? ["fully sequential DAG: fan-out clamped to one worker"] : []),
		...(input.parallelWrites && input.writeTaskCount > 0 ? ["worktree-isolated parallel writes enabled"] : []),
		input.fullySequential
			? `${input.taskCount} sequential task${input.taskCount === 1 ? "" : "s"}`
			: input.independentTasks
				? `${input.taskCount} dependency-free task${input.taskCount === 1 ? "" : "s"}`
				: `${input.taskCount} dependency-aware task${input.taskCount === 1 ? "" : "s"}`,
		input.parallelWrites
			? `${readOnlyWorkers} parallel read-only / ${input.writeTaskCount} worktree-isolated write`
			: `${readOnlyWorkers} parallel read-only / ${input.writeTaskCount} exclusive`,
		`fan-out capped at ${workerCount} by useful parallelism and concurrency budget`,
	];
	const uncertainty = complexity === "simple" ? 0.15 : complexity === "moderate" ? 0.4 : complexity === "complex" ? 0.65 : 0.8;
	const risk = input.writeTaskCount === 0 ? 0.2 : Math.min(1, 0.45 + input.writeTaskCount / input.taskCount * 0.45);
	const feedbackClarity = complexity === "simple" ? 0.4 : complexity === "moderate" ? 0.5 : 0.65;
	const informationReusePotential =
		readOnlyWorkers >= 2 && (complexity === "complex" || complexity === "extreme") ? 0.7 : 0.4;
	const computeBudget = Math.min(1, input.maxConcurrency / Math.max(1, input.taskCount));
	const organization = planOrganization({
		taskCount: input.taskCount,
		writeTaskCount: input.writeTaskCount,
		uncertainty,
		risk,
		taskClass: input.taskClass,
		prior: input.organizationHistory,
		feedbackClarity,
		informationReusePotential,
		computeBudget,
	});
	reasons.push(`organization: ${organization.topology} (${organization.phases.join(" → ")})`);
	if (organization.maxParticipants < workerCount) reasons.push(`organization participation cap: ${organization.maxParticipants}`);
	return { complexity, workerCount, readOnlyWorkers, writeWorkers: input.writeTaskCount, reasons, organization, independentTasks: input.independentTasks === true, ...(input.parallelWrites ? { parallelWrites: true } : {}) };
}
