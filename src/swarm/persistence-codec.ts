import type { SwarmIntelligencePlan } from "./intelligence.ts";

const COMPLEXITIES = new Set(["simple", "moderate", "complex", "extreme"]);

export function parseSwarmIntelligencePlan(raw: string | undefined): SwarmIntelligencePlan | undefined {
	if (!raw) return undefined;
	try {
		const plan = JSON.parse(raw) as Partial<SwarmIntelligencePlan>;
		if (!plan || typeof plan !== "object") return undefined;
		if (!COMPLEXITIES.has(String(plan.complexity))) return undefined;
		if (!Number.isInteger(plan.workerCount) || plan.workerCount! < 1 || plan.workerCount! > 1000) return undefined;
		if (!Number.isInteger(plan.readOnlyWorkers) || plan.readOnlyWorkers! < 0) return undefined;
		if (!Number.isInteger(plan.writeWorkers) || plan.writeWorkers! < 0) return undefined;
		if (!Array.isArray(plan.reasons) || plan.reasons.some(reason => typeof reason !== "string")) return undefined;
		if (plan.independentTasks !== undefined && typeof plan.independentTasks !== "boolean") return undefined;
		return plan as SwarmIntelligencePlan;
	} catch {
		return undefined;
	}
}

export function parsePositiveEpoch(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}
