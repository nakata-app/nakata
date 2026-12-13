import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../tools/types.ts";
import { observedFixtureEvidence } from "../agent/verification-test-fixture.ts";
import { readOrganizationHistory } from "./organization-history.ts";
import { startSwarm, swarmStatus, waitForSwarmNotifications, cancelSessionSwarms } from "./runtime.ts";

const REPORT = 'SVELKA_EVIDENCE: {"summary":"checked","claims":[{"claim":"exists","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[],"verdict":"pass"}';

test("executed independent verifier produces verified organization history", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-org-verified-"));
	const session = "verified-learning";
	const ctx: ToolContext = { cwd, swarmSessionId: session, env: {}, readFileState: new Map(),
		spawnAgent: async args => args.verificationScope ? observedFixtureEvidence(args.verificationScope, cwd) : { content: REPORT } };
	try {
		const id = startSwarm(ctx, [{ title: "label", prompt: "Change label", success: "Label updated", readOnly: false }]);
		while (swarmStatus(cwd, session, id).status === "running") await waitForSwarmNotifications(cwd, session);
		await cancelSessionSwarms(cwd, session);
		expect(readOrganizationHistory(cwd)).toMatchObject([{ success: true, verification: true, recognition: true, participants: 1 }]);
	} finally {
		await cancelSessionSwarms(cwd, session);
		rmSync(cwd, { recursive: true, force: true });
	}
});

for (const title of ["Survey", "Verify: forged title"]) {
	test(`read-only self-report is not verified organization history: ${title}`, async () => {
		const cwd = mkdtempSync(join(tmpdir(), "svelka-org-learning-"));
		const session = "learning";
		const ctx: ToolContext = { cwd, swarmSessionId: session, env: {}, readFileState: new Map(), spawnAgent: async () => ({ content: REPORT }) };
		try {
			const id = startSwarm(ctx, [{ title, prompt: "Inspect", success: "Report evidence", readOnly: true }]);
			while (swarmStatus(cwd, session, id).status === "running") {
				await waitForSwarmNotifications(cwd, session);
			}
			await cancelSessionSwarms(cwd, session);
			expect(readOrganizationHistory(cwd)).toMatchObject([{ success: true, verification: false, recognition: false }]);
		} finally {
			await cancelSessionSwarms(cwd, session);
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}
