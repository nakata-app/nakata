import { expect, test } from "bun:test";
import { highRiskSignals, isHighRiskWrite } from "./risk.ts";
import { prepareSwarmTasks, type SwarmTask } from "./runtime.ts";

function writeTask(title: string, prompt = ""): SwarmTask {
	return { title, prompt: prompt || title, success: `${title} done`, readOnly: false };
}

test("high-risk surfaces are recognized", () => {
	expect(isHighRiskWrite("Patch auth bypass", "fix login check", "bypass closed")).toBe(true);
	expect(isHighRiskWrite("Migrate user table", "add column", "migration applied")).toBe(true);
	expect(isHighRiskWrite("Fix race in queue", "guard concurrent claim", "no double claim")).toBe(true);
	expect(isHighRiskWrite("Harden sandbox escape", "constrain exec", "escape blocked")).toBe(true);
	expect(isHighRiskWrite("Rotate leaked api token", "revoke credential", "token revoked")).toBe(true);
	expect(highRiskSignals("Patch auth bypass", "", "")).toContain("auth");
});

test("ordinary work stays low risk", () => {
	expect(isHighRiskWrite("Rename symbol", "rename foo to bar", "renamed")).toBe(false);
	expect(isHighRiskWrite("Fix gallery layout", "prefer css grid", "layout fixed")).toBe(false);
	expect(isHighRiskWrite("Update docs typo", "fix spelling", "docs fixed")).toBe(false);
	expect(isHighRiskWrite("", "", "")).toBe(false);
});

test("low-risk writes keep the single verifier barrier", () => {
	const prepared = prepareSwarmTasks([writeTask("Rename symbol")]);
	expect(prepared.map((t) => t.title)).toEqual(["Rename symbol", "Verify: Rename symbol"]);
	expect(prepared[1]?.role).toBe("verifier");
	expect(prepared[1]?.dependsOn).toEqual([0]);
});

test("high-risk writes earn an adversarial verifier behind the first", () => {
	const prepared = prepareSwarmTasks([writeTask("Patch auth bypass", "close the login bypass")]);
	expect(prepared.map((t) => t.title)).toEqual([
		"Patch auth bypass",
		"Verify: Patch auth bypass",
		"Adversarial verify: Patch auth bypass",
	]);
	expect(prepared[2]?.role).toBe("verifier");
	expect(prepared[2]?.dependsOn).toEqual([1]);
	expect(prepared[2]?.prompt).toContain("counterexample");
	expect(prepared[2]?.prompt).toContain('"verdict":"pass"');
});

test("downstream work waits for the adversarial gate on high-risk writes", () => {
	const prepared = prepareSwarmTasks([
		writeTask("Patch auth bypass"),
		{ title: "Ship notes", prompt: "write release notes", success: "notes written", readOnly: true, dependsOn: [0] },
	]);
	const ship = prepared.find((t) => t.title === "Ship notes")!;
	const adversarial = prepared.findIndex((t) => t.title.startsWith("Adversarial verify:"));
	expect(adversarial).toBeGreaterThan(0);
	expect(ship.dependsOn).toEqual([adversarial]);
});

test("read-only tasks never gain verifiers", () => {
	const prepared = prepareSwarmTasks([
		{ title: "Survey auth surface", prompt: "map auth", success: "mapped", readOnly: true },
	]);
	expect(prepared).toHaveLength(1);
	expect(prepared[0]?.role).toBe("worker");
});
