import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evolveCommand, renderEvolutionInsights } from "./evolve.ts";

describe("/evolve command", () => {
	test("renders durable episode and organization insights for status and insights actions", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nakata-evolve-cmd-"));
		try {
			const direct = renderEvolutionInsights(cwd);
			expect(direct).toContain("episodes=");
			expect(direct).toContain("clusters=");
			expect(direct).toContain("organizationRuns=");

			const ctx = { cwd } as Parameters<typeof evolveCommand.execute>[1];
			const statusRes = await evolveCommand.execute({ args: ["status"], raw: "/evolve status" }, ctx);
			expect(statusRes.isError).toBeUndefined();
			expect(statusRes.content).toContain("episodes=");

			const insightsRes = await evolveCommand.execute({ args: ["insights"], raw: "/evolve insights" }, ctx);
			expect(insightsRes.isError).toBeUndefined();
			expect(insightsRes.content).toContain("clusters=");

			const badRes = await evolveCommand.execute({ args: ["unknown"], raw: "/evolve unknown" }, ctx);
			expect(badRes.isError).toBe(true);
			expect(badRes.content).toContain("Usage:");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
