import { describe, expect, test } from "bun:test";
import { makeAgentRunner } from "../agent/subagent.ts";
import { resolveAgentMaxTurns } from "../agent/subagent-policy.ts";
import { buildRegistry } from "../cli/registry-setup.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { DEFAULT_SWARM_CONCURRENCY } from "../swarm/concurrency.ts";
import type { ToolContext } from "../tools/types.ts";
import type { CompletionRequest } from "../types/core.ts";
import { dispatchFleet } from "./fleet.ts";
import { makeDispatchNest, nestConcurrency, nestTotalBudget } from "./nest.ts";
import { MAX_NEST_PER_DISPATCH, MAX_ZEUS_PER_DISPATCH, NEST_PROFILES, ZEUS_PROFILES } from "./profiles.ts";
import { makeDispatchZeus } from "./zeus.ts";

interface CapturedReq {
	systemPrompt: string;
	messages: Array<{ type: string; content: string }>;
}

function captureReq(req: CompletionRequest): CapturedReq {
	return {
		systemPrompt: req.systemPrompt,
		messages: req.messages.map((m) => ({ type: m.type, content: m.content })),
	};
}

function captureProvider(responseText: string) {
	const requests: CapturedReq[] = [];
	const provider = {
		type: "openai",
		model: "test",
		async *complete(req: CompletionRequest) {
			requests.push(captureReq(req));
			yield { type: "text", content: responseText };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
	return { provider, requests };
}

describe("Fleet / Nest / Zeus / Swarm KV prefix sharing & quota defaults", () => {
	test("Zeus sibling workers share identical systemPrompt even with distinct tasks and per-task lessons", async () => {
		const { provider, requests } = captureProvider(
			"SUMMARY: ok\nCONFIDENCE: 90\nCLAIM: checked\nEVIDENCE: src/a.ts:1\nCONTRADICTIONS: none\nFINDINGS: ok",
		);
		const dispatch = makeDispatchZeus({
			provider,
			model: "test",
			maxTokens: 256,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
			lessonRetriever: (q) => `- [do] lesson-for:${q}`,
		});

		const res = await dispatch([
			{ type: "scout", task: "Inspect alpha module" },
			{ type: "scout", task: "Inspect beta module" },
		]);
		expect(res.isError).toBeFalsy();
		expect(requests).toHaveLength(2);
		expect(requests[0]!.systemPrompt).toBe(requests[1]!.systemPrompt);
		expect(requests[0]!.systemPrompt).not.toContain("Inspect alpha");
		expect(requests[0]!.systemPrompt).not.toContain("lesson-for:");
		const userTexts = requests.map((r) => r.messages[0]?.content ?? "");
		expect(userTexts.some((t) => t.includes("lesson-for:Inspect alpha module") && t.includes("Inspect alpha module"))).toBe(true);
		expect(userTexts.some((t) => t.includes("lesson-for:Inspect beta module") && t.includes("Inspect beta module"))).toBe(true);
	});

	test("Nest sibling workers at the same depth share identical systemPrompt across distinct tasks", async () => {
		const { provider, requests } = captureProvider(
			"SUMMARY: ok\nCONFIDENCE: 85\nCLAIM: checked\nEVIDENCE: src/b.ts:1\nCONTRADICTIONS: none\nFINDINGS: ok",
		);
		const dispatch = makeDispatchNest({
			provider,
			model: "test",
			maxTokens: 256,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		});

		const res = await dispatch([
			{ type: "nest-scout", task: "Trace module one" },
			{ type: "nest-scout", task: "Trace module two" },
		]);
		expect(res.isError).toBeFalsy();
		expect(requests).toHaveLength(2);
		expect(requests[0]!.systemPrompt).toBe(requests[1]!.systemPrompt);
		expect(requests[0]!.systemPrompt).not.toContain("Trace module");
		const userTexts = requests.map((r) => r.messages[0]?.content ?? "");
		expect(userTexts.some((t) => t.includes("Task: Trace module one"))).toBe(true);
		expect(userTexts.some((t) => t.includes("Task: Trace module two"))).toBe(true);
	});

	test("Fleet sibling workers share identical systemPrompt while task text rides in user messages", async () => {
		const requests: CapturedReq[] = [];
		let callIdx = 0;
		const provider = {
			type: "openai",
			model: "test",
			async *complete(req: CompletionRequest) {
				requests.push(captureReq(req));
				callIdx++;
				if (callIdx === 1) {
					yield {
						type: "text",
						content: JSON.stringify([
							{ type: "scout", task: "Map router module", reasoning: "parallel A" },
							{ type: "scout", task: "Map cache module", reasoning: "parallel B" },
						]),
					};
				} else {
					yield {
						type: "text",
						content:
							'SUMMARY: done\nCONFIDENCE: 90\nFINDINGS: ok\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"checked","evidence":["src/a.ts:1"]}],"verification":["read"],"uncertainties":[]}',
					};
				}
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["test"];
			},
		} as unknown as LLMProvider;

		const result = await dispatchFleet("Inspect router and cache", {
			provider,
			workerModel: "test",
			maxTokens: 256,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		});
		expect(result.workers).toBe(2);
		// requests[0] is the router call; requests[1] and requests[2] are the two scout workers
		const workerReqs = requests.slice(1);
		expect(workerReqs).toHaveLength(2);
		expect(workerReqs[0]!.systemPrompt).toBe(workerReqs[1]!.systemPrompt);
		expect(workerReqs[0]!.systemPrompt).not.toContain("Map router module");
		expect(workerReqs[0]!.systemPrompt).not.toContain("Map cache module");
		const workerUsers = workerReqs.map((r) => r.messages[0]?.content ?? "");
		expect(workerUsers.some((t) => t.includes("Task: Map router module"))).toBe(true);
		expect(workerUsers.some((t) => t.includes("Task: Map cache module"))).toBe(true);
	});

	test("Subagent / Swarm runner appends agentInstructions AFTER shared base systemPrompt to preserve KV prefix", async () => {
		const { provider, requests } = captureProvider("done");
		const sharedBase = "SHARED_BASE_SYSTEM_PROMPT_PREFIX_FOR_KV_CACHE";
		const runner = makeAgentRunner({
			provider,
			model: "test",
			maxTokens: 256,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
			buildSystemPrompt: async () => sharedBase,
		});

		await Promise.all([
			runner.spawn({ prompt: "Worker A", agentInstructions: "Role A instructions", readOnly: true }),
			runner.spawn({ prompt: "Worker B", agentInstructions: "Role B instructions", readOnly: true }),
		]);

		expect(requests).toHaveLength(2);
		for (const req of requests) {
			expect(req.systemPrompt.startsWith(sharedBase)).toBe(true);
		}
		expect(requests.some((r) => r.systemPrompt.includes("Role A instructions"))).toBe(true);
		expect(requests.some((r) => r.systemPrompt.includes("Role B instructions"))).toBe(true);
	});

	test("raised concurrency, dispatch, and turn defaults honor NAKATA_* and SVELKA_* overrides", () => {
		expect(DEFAULT_SWARM_CONCURRENCY).toBe(16);
		expect(MAX_ZEUS_PER_DISPATCH).toBe(12);
		expect(MAX_NEST_PER_DISPATCH).toBe(12);
		expect(ZEUS_PROFILES.tester.maxTurns).toBe(20);
		expect(ZEUS_PROFILES.verifier.maxTurns).toBe(24);
		expect(NEST_PROFILES["nest-reviewer"].maxTurns).toBe(24);
		expect(nestConcurrency({} as NodeJS.ProcessEnv)).toBe(6);
		expect(nestConcurrency({ NAKATA_NEST_CONCURRENCY: "10" } as NodeJS.ProcessEnv)).toBe(10);
		expect(nestConcurrency({ SVELKA_NEST_CONCURRENCY: "99" } as NodeJS.ProcessEnv)).toBe(MAX_NEST_PER_DISPATCH);
		expect(nestTotalBudget({ NAKATA_NEST_TOTAL_BUDGET: "128" } as NodeJS.ProcessEnv)).toBe(128);
		expect(resolveAgentMaxTurns({} as NodeJS.ProcessEnv)).toBe(60);
		expect(resolveAgentMaxTurns({ NAKATA_AGENT_MAX_TURNS: "80" } as NodeJS.ProcessEnv)).toBe(80);
	});
});
