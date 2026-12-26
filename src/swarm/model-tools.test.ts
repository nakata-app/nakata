import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { swarmStartTool } from "../tools/swarm.ts";
import { swarmStatusTool, swarmCancelTool } from "../tools/swarm-control.ts";
import { DEFAULT_SWARM_CONCURRENCY } from "./concurrency.ts";
import { drainSwarmNotifications, waitForSwarmNotifications, swarmStatus, cancelSessionSwarms } from "./runtime.ts";
import type { ToolContext } from "../tools/types.ts";
import { buildRegistry } from "../cli/registry-setup.ts";
import { runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { observedFixtureEvidence } from "../agent/verification-test-fixture.ts";

const tasks = (write = false, count = 5) => Array.from({ length: count }, (_, i) => ({ title: `task ${i}`, prompt: `Inspect part ${i}`, success: "Report evidence", readOnly: !write }));
function context(): ToolContext {
	return { cwd: mkdtempSync(join(tmpdir(), "svelka-model-swarm-")), env: {}, readFileState: new Map(), swarmSessionId: "parent" };
}
async function cleanup(ctx: ToolContext) {
	await cancelSessionSwarms(ctx.cwd, ctx.swarmSessionId!);
	rmSync(ctx.cwd, { recursive: true, force: true });
}
async function finish(ctx: ToolContext, id: string) {
	while (swarmStatus(ctx.cwd, ctx.swarmSessionId!, id).status === "running") await waitForSwarmNotifications(ctx.cwd, ctx.swarmSessionId!);
	return swarmStatus(ctx.cwd, ctx.swarmSessionId!, id);
}
test("swarm tools are advertised and reject incomplete tasks", async () => {
	const registry = buildRegistry();
	for (const name of ["SwarmStart", "SwarmStatus", "SwarmResume", "SwarmCancel"]) expect(registry.toDefinitions().some(t => t.name === name)).toBe(true);
	const ctx = context();
	try { expect((await swarmStartTool.execute({ tasks: [{ prompt: "missing contract" }] }, ctx)).isError).toBe(true); }
	finally { await cleanup(ctx); }
});
test("bounded parallel reads retain context, results and session ownership", async () => {
	const ctx = context();
	let live = 0, peak = 0;
	ctx.spawnAgent = async args => {
		expect(args.readOnly).toBe(true); expect(args.prompt).toContain("Report evidence");
		peak = Math.max(peak, ++live); await Bun.sleep(15); live--;
		return { content: 'Evidence collected\nSVELKA_EVIDENCE: {"summary":"collected","claims":[{"claim":"part inspected","evidence":["direct inspection"]}],"verification":["inspection"],"uncertainties":[]}' };
	};
	try {
		const result = await swarmStartTool.execute({ tasks: tasks(false, DEFAULT_SWARM_CONCURRENCY + 2) }, ctx);
		expect(result.isError).not.toBe(true);
		const id = JSON.parse(result.content).runId;
		const status = await finish(ctx, id);
		expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(DEFAULT_SWARM_CONCURRENCY);
		expect(status.status).toBe("completed"); expect(status.tasks.every(t => t.result?.includes("Evidence collected"))).toBe(true);
		expect((await swarmStatusTool.execute({ runId: id }, { ...ctx, swarmSessionId: "other" })).isError).toBe(true);
		expect((await swarmStatusTool.execute({ runId: "../outside" }, ctx)).isError).toBe(true);
	} finally { await cleanup(ctx); }
});
test("writes serialize while generated independent verifiers may fan out", async () => {
	const ctx = context(); let writes = 0, writePeak = 0, verifiers = 0;
	ctx.spawnAgent = async args => {
		if (args.description?.startsWith("Verify:")) {
			verifiers++;
			await Bun.sleep(5);
			return observedFixtureEvidence(args.verificationScope, ctx.cwd);
		}
		writePeak = Math.max(writePeak, ++writes);
		await Bun.sleep(5);
		writes--;
		return { content: 'written\nSVELKA_EVIDENCE: {"summary":"written","claims":[{"claim":"write finished","evidence":["worker result"]}],"verification":["write"],"uncertainties":[]}' };
	};
	try {
		const id = JSON.parse((await swarmStartTool.execute({ tasks: tasks(true) }, ctx)).content).runId;
		const finished = await finish(ctx, id);
		expect(writePeak).toBe(1);
		expect(verifiers).toBe(5);
		expect(finished.status).toBe("completed");
		ctx.spawnAgent = async args => {
			await new Promise<void>(resolve => { if (args.signal?.aborted) resolve(); else args.signal?.addEventListener("abort", () => resolve(), { once: true }); });
			return { content: "cancelled", isError: true };
		};
		const second = JSON.parse((await swarmStartTool.execute({ tasks: tasks() }, ctx)).content).runId;
		const cancelled = await swarmCancelTool.execute({ runId: second }, ctx);
		expect(JSON.parse(cancelled.content).status).toBe("cancelled");
		expect(swarmStatus(ctx.cwd, ctx.swarmSessionId!, second).tasks.every(t => t.status === "cancelled")).toBe(true);
	} finally { await cleanup(ctx); }
});
test("detached completion stays buffered instead of polling the parent model", async () => {
	const ctx = context(); let requests = 0; let sawNotice = false;
	ctx.spawnAgent = async () => { await Bun.sleep(20); return { content: 'checked\nSVELKA_EVIDENCE: {"summary":"checked","claims":[{"claim":"checked","evidence":["worker result"]}],"verification":["check"],"uncertainties":[]}' }; };
	try {
		await swarmStartTool.execute({ tasks: tasks() }, ctx);
		const provider: LLMProvider = { type: "openai" as never, model: "mock", completeSync: async () => "", healthCheck: async () => true, listModels: async () => [],
			async *complete(req) { requests++; sawNotice ||= req.messages.some(m => typeof m.content === "string" && m.content.includes("SwarmStatus")); yield { type: "text", content: "Checking results." }; yield { type: "done", stopReason: "stop" }; } };
		for await (const _ of runAgent({ provider, model: "mock", maxTokens: 10, tools: [], executeTool: async () => ({ content: "" }), systemPrompt: "", messages: [{ type: "user", content: "Review" }], maxTurns: 20,
			drainPendingUserMessages: () => drainSwarmNotifications(ctx.cwd, ctx.swarmSessionId!), waitForPendingUserMessages: () => waitForSwarmNotifications(ctx.cwd, ctx.swarmSessionId!),
		})) { /* drive the real parent loop */ }
		expect(requests).toBe(1); expect(sawNotice).toBe(false);
		await Bun.sleep(30);
		expect(drainSwarmNotifications(ctx.cwd, ctx.swarmSessionId!).some(m => m.includes("SwarmStatus"))).toBe(true);
	} finally { await cleanup(ctx); }
});
