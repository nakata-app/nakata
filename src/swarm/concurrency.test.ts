import { expect, test } from "bun:test";
import {
	DEFAULT_SWARM_CONCURRENCY,
	MAX_SWARM_CONCURRENCY,
	resolveSwarmConcurrency,
} from "./concurrency.ts";

test("swarm concurrency remains conservative unless the operator opts in", () => {
	expect(resolveSwarmConcurrency(undefined)).toBe(DEFAULT_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("")).toBe(DEFAULT_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("0")).toBe(DEFAULT_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("-1")).toBe(DEFAULT_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("1.5")).toBe(DEFAULT_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("garbage")).toBe(DEFAULT_SWARM_CONCURRENCY);
});

test("operator can opt into 1000 concurrent swarm slots but never exceed the hard ceiling", () => {
	expect(resolveSwarmConcurrency("8")).toBe(8);
	expect(resolveSwarmConcurrency("200")).toBe(200);
	expect(resolveSwarmConcurrency("1000")).toBe(MAX_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("1001")).toBe(MAX_SWARM_CONCURRENCY);
	expect(resolveSwarmConcurrency("999999")).toBe(MAX_SWARM_CONCURRENCY);
});
