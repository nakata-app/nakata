import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listInspectableSessions, sessionDetail } from "./session-list.ts";
import { appendOrganizationOutcome } from "../swarm/organization-history.ts";
import { startSwarm, swarmStatus } from "../swarm/runtime.ts";
import type { ToolContext } from "../tools/types.ts";

test("completed swarm keeps its intelligence plan visible to the inspector", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-intelligence-inspector-"));
	const sessionId = "owner";
	try {
		const id = startSwarm({
			cwd,
			swarmSessionId: sessionId,
			spawnAgent: async () => ({
				content: 'done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"read","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}',
			}),
		} as unknown as ToolContext, [
			{ title: "a", prompt: "a", success: "a", readOnly: true },
			{ title: "b", prompt: "b", success: "b", readOnly: true },
			{ title: "c", prompt: "c", success: "c", readOnly: true },
		]);
		while (swarmStatus(cwd, sessionId, id).status === "running") await Bun.sleep(5);

		const listed = listInspectableSessions(cwd, sessionId).find(s => s.id === id);
		expect(listed?.intelligence).toMatchObject({ complexity: "moderate", workerCount: 3 });
		const detail = sessionDetail("swarm", id, cwd, sessionId);
		expect(detail?.intelligence?.reasons.length).toBeGreaterThan(0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});


test("swarm planner reuses verified organization history for the same task class", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-organization-learning-"));
	const sessionId = "owner";
	try {
		for (let i = 0; i < 2; i++) {
			appendOrganizationOutcome(cwd, {
				topology: "challenge-repair",
				taskClass: "read:small:normal",
				success: true,
				cost: 10,
				recognition: true,
				verification: true,
			});
			appendOrganizationOutcome(cwd, {
				topology: "parallel-discovery",
				taskClass: "read:small:normal",
				success: false,
				cost: 10,
				recognition: false,
				verification: false,
			});
		}
		const id = startSwarm({
			cwd,
			swarmSessionId: sessionId,
			spawnAgent: async () => ({
				content: 'done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"read","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}',
			}),
		} as unknown as ToolContext, [
			{ title: "a", prompt: "inspect a", success: "report a", readOnly: true },
			{ title: "b", prompt: "inspect b", success: "report b", readOnly: true },
		]);
		const first = swarmStatus(cwd, sessionId, id);
		expect(first.intelligence?.organization?.topology).toBe("challenge-repair");
		while (swarmStatus(cwd, sessionId, id).status === "running") await Bun.sleep(5);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
