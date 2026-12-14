import { expect, test } from "bun:test";
import { isFullySequentialDag, isFullySequentialDependencyGraph, planSwarmIntelligence } from "./intelligence.ts";

test("small work does not inflate into a full swarm", () => {
	expect(planSwarmIntelligence({ taskCount: 1, writeTaskCount: 0, maxConcurrency: 8 })).toMatchObject({
		complexity: "simple",
		workerCount: 1,
	});
	expect(planSwarmIntelligence({ taskCount: 3, writeTaskCount: 0, maxConcurrency: 8 })).toMatchObject({
		complexity: "moderate",
		workerCount: 3,
	});
});

test("write-heavy work does not allocate useless parallel writers", () => {
	expect(planSwarmIntelligence({ taskCount: 8, writeTaskCount: 8, maxConcurrency: 8 })).toMatchObject({
		complexity: "complex",
		workerCount: 1,
		readOnlyWorkers: 0,
		writeWorkers: 8,
	});
});

test("mixed work fans out discovery while runtime keeps writes serialized", () => {
	expect(planSwarmIntelligence({ taskCount: 10, writeTaskCount: 2, maxConcurrency: 6 })).toMatchObject({
		complexity: "extreme",
		workerCount: 6,
		readOnlyWorkers: 8,
		writeWorkers: 2,
	});
});

test("explicit worker request can lower but never raise safety budgets", () => {
	expect(planSwarmIntelligence({ taskCount: 12, writeTaskCount: 0, requestedWorkers: 3, maxConcurrency: 8 }).workerCount).toBe(3);
	expect(planSwarmIntelligence({ taskCount: 12, writeTaskCount: 0, requestedWorkers: 99, maxConcurrency: 8 }).workerCount).toBe(8);
});

test("invalid planner inputs fail closed", () => {
	expect(() => planSwarmIntelligence({ taskCount: 0, writeTaskCount: 0, maxConcurrency: 3 })).toThrow();
	expect(() => planSwarmIntelligence({ taskCount: 2, writeTaskCount: 3, maxConcurrency: 3 })).toThrow();
	expect(() => planSwarmIntelligence({ taskCount: 2, writeTaskCount: 0, requestedWorkers: 0, maxConcurrency: 3 })).toThrow();
});

test("fully sequential DAG clamps fan-out to one worker", () => {
	expect(planSwarmIntelligence({ taskCount: 4, writeTaskCount: 0, maxConcurrency: 8, fullySequential: true }).workerCount).toBe(1);
	expect(planSwarmIntelligence({ taskCount: 4, writeTaskCount: 0, maxConcurrency: 8, fullySequential: false }).workerCount).toBe(4);
	expect(planSwarmIntelligence({ taskCount: 6, writeTaskCount: 0, maxConcurrency: 6, independentTasks: true })).toMatchObject({
		workerCount: 6,
		independentTasks: true,
	});
	expect(isFullySequentialDag([{},{ dependsOn:[0] },{ dependsOn:[1] }])).toBe(true);
	expect(isFullySequentialDag([{},{},{ dependsOn:[0,1] }])).toBe(false);
	expect(isFullySequentialDependencyGraph([{ id: 20, dependencyIds: [10] }, { id: 30, dependencyIds: [20] }, { id: 40, dependencyIds: [30] }])).toBe(true);
	expect(isFullySequentialDependencyGraph([{ id: 20, dependencyIds: [] }, { id: 30, dependencyIds: [] }])).toBe(false);
});
