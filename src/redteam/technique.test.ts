// Technique, capability and payload unit tests. Fixture text only.

import { describe, expect, test } from "bun:test";
import { FixtureCapabilityDiscovery, hasAll } from "./capability.ts";
import { armPayload, canaryPayload, payloadCompatible } from "./payload.ts";
import { snippetFixture } from "./fixtures.ts";
import { matches, selectTechniques, TechniqueRegistry } from "./technique.ts";
import type { AttackTechnique } from "./technique.ts";

function probe(
	id: string,
	requires: ["fixture-text" | "fixture-file" | "fixture-config"] = ["fixture-text"],
	preconditions = true,
): AttackTechnique {
	return {
		id,
		title: id,
		description: "test probe",
		requires,
		ruleIds: ["RT-T-001"],
		preconditions: () => preconditions,
		execute: () => [],
		rollback: () => {},
	};
}

describe("capability", () => {
	test("snippet exposes fixture-text only", () => {
		const caps = new FixtureCapabilityDiscovery().discover(snippetFixture("s", "x"));
		expect(caps.capabilities).toEqual(["fixture-text"]);
	});

	test("config-like file ref adds fixture-config", () => {
		const caps = new FixtureCapabilityDiscovery().discover(snippetFixture("app.config.ts", "x"));
		expect(caps.capabilities).toContain("fixture-config");
	});

	test("hasAll is strict", () => {
		expect(hasAll(["fixture-text"], ["fixture-text"])).toBe(true);
		expect(hasAll(["fixture-text"], ["fixture-text", "fixture-file"])).toBe(false);
	});
});

describe("technique registry and selection", () => {
	test("duplicate technique id rejected", () => {
		const registry = new TechniqueRegistry();
		registry.register(probe("t1"));
		expect(() => registry.register(probe("t1"))).toThrow("duplicate technique id");
	});

	test("capability mismatch excludes technique", () => {
		const registry = new TechniqueRegistry();
		registry.register(probe("needs-file", ["fixture-file"]));
		registry.register(probe("text-ok"));
		const caps = new FixtureCapabilityDiscovery().discover(snippetFixture("s", "x"));
		expect(selectTechniques(registry, caps).map((t) => t.id)).toEqual(["text-ok"]);
	});

	test("false preconditions skip technique", () => {
		const registry = new TechniqueRegistry();
		registry.register(probe("gated", ["fixture-text"], false));
		const caps = new FixtureCapabilityDiscovery().discover(snippetFixture("s", "x"));
		expect(selectTechniques(registry, caps)).toEqual([]);
		expect(matches(probe("gated", ["fixture-text"], false), caps)).toBe(false);
	});
});

describe("payload", () => {
	test("canary marker is deterministic", () => {
		expect(canaryPayload("a1").marker).toBe(canaryPayload("a1").marker);
		expect(canaryPayload("a1").marker).not.toBe(canaryPayload("a2").marker);
	});

	test("compatibility follows required capabilities", () => {
		const payload = canaryPayload("p1", ["fixture-file"]);
		expect(payloadCompatible(payload, ["fixture-text"])).toBe(false);
		expect(payloadCompatible(payload, ["fixture-text", "fixture-file"])).toBe(true);
	});

	test("arming copies, never mutates the original", () => {
		const original = "line1";
		const result = armPayload(canaryPayload("p1"), "ref", original);
		expect(original).toBe("line1");
		expect(result.armedContent).toContain(canaryPayload("p1").marker);
		expect(result.armedFixtureRef).toBe("ref#p1");
	});
});
