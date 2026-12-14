#!/usr/bin/env bun
// Smoke test: the Agent tool (sub-agent launcher). Thin but real: validates the
// prompt, refuses when no spawner is wired (headless / inside a sub-agent), and
// otherwise delegates to ctx.spawnAgent passing prompt/description/subagentType.
// Also tests agentRegistry integration: definition fields (tools, instructions,
// isolation) are picked up when subagent_type matches a registered agent.
// Deterministic: ctx.spawnAgent is a local mock (no real nested runQuery).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAgentRunner } from "../src/agent/subagent.ts";
import { agentRegistry } from "../src/agents/registry.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { agentTool } from "../src/tools/agent.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	// ── prompt validation ───────────────────────────────────────────────────
	check(
		"missing prompt errors",
		Boolean((await agentTool.execute({}, baseCtx())).isError),
	);
	check(
		"empty/whitespace prompt errors",
		Boolean((await agentTool.execute({ prompt: "   " }, baseCtx())).isError),
	);

	// ── no spawner wired (headless / nested sub-agent) ──────────────────────────
	{
		const r = await agentTool.execute({ prompt: "do the thing" }, baseCtx());
		check(
			"refuses when no spawnAgent is available",
			Boolean(r.isError) && r.content.includes("not available"),
		);
	}

	// ── delegates to spawnAgent, forwarding all args ──────────────────────────
	{
		let captured:
			| { prompt?: string; description?: string; subagentType?: string }
			| undefined;
		const ctx: ToolContext = {
			...baseCtx(),
			spawnAgent: async (a) => {
				captured = a;
				return { content: "SUBAGENT_RESULT" };
			},
		};
		const r = await agentTool.execute(
			{
				prompt: "research X",
				description: "do research",
				subagent_type: "explorer",
			},
			ctx,
		);
		check(
			"delegates and returns the sub-agent's result",
			!r.isError && r.content === "SUBAGENT_RESULT",
		);
		check("forwards the prompt", captured?.prompt === "research X");
		check("forwards the description", captured?.description === "do research");
		check(
			"maps subagent_type -> subagentType",
			captured?.subagentType === "explorer",
		);
	}

	// ── propagates a sub-agent error ───────────────────────────────────────────
	{
		const ctx: ToolContext = {
			...baseCtx(),
			spawnAgent: async () => ({ content: "sub failed", isError: true }),
		};
		const r = await agentTool.execute({ prompt: "x" }, ctx);
		check(
			"propagates a sub-agent error result",
			Boolean(r.isError) && r.content === "sub failed",
		);
	}

	// ── agentRegistry integration: applies definition fields to spawnAgent ────
	const tmpDir = mkdtempSync(join(tmpdir(), "svelka-test-agent-"));
	const agentsDir = join(tmpDir, ".svelka", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const memDir = join(tmpDir, ".svelka", "agents", "memory", "explorer");
	mkdirSync(memDir, { recursive: true });
	writeFileSync(
		join(memDir, "MEMORY.md"),
		"Previous findings: explored /var/log, found nothing.",
	);
	writeFileSync(
		join(agentsDir, "explorer.md"),
		[
			"---",
			"name: explorer",
			"tools: Read,Grep,Bash",
			"disallowedTools: Write,Edit",
			"isolation: inline",
			"permissionMode: plan",
			"---",
			"# Explorer Agent",
			"Do not modify files. Only read and report.",
		].join("\n"),
	);

	agentRegistry.load(tmpDir);
	check("registry: loaded before agent tool test", agentRegistry.size === 1);
	{
		let captured: Record<string, unknown> | undefined;
		const ctx: ToolContext = {
			...baseCtx(),
			cwd: tmpDir,
			spawnAgent: async (a) => {
				captured = a as Record<string, unknown>;
				return { content: "ok" };
			},
		};
		const r = await agentTool.execute(
			{ prompt: "explore X", subagent_type: "explorer" },
			ctx,
		);
		check(
			"registry wiring: returns sub-agent result",
			!r.isError && r.content === "ok",
		);
		check(
			"registry wiring: allowedTools from definition",
			JSON.stringify(captured?.allowedTools) ===
				JSON.stringify(["Read", "Grep", "Bash"]),
		);
		check(
			"registry wiring: disallowedTools from definition",
			JSON.stringify(captured?.disallowedTools) ===
				JSON.stringify(["Write", "Edit"]),
		);
		check(
			"registry wiring: isolation from definition",
			captured?.isolation === "inline",
		);
		check(
			"registry wiring: includes memory in agentInstructions",
			typeof captured?.agentInstructions === "string" &&
				(captured!.agentInstructions as string).includes("Previous findings"),
		);
		check(
			"registry wiring: includes definition instructions",
			typeof captured?.agentInstructions === "string" &&
				(captured!.agentInstructions as string).includes("Do not modify files"),
		);
	}

	// ── registry: subagent_type with no matching definition passes through ────
	{
		let captured: Record<string, unknown> | undefined;
		const ctx: ToolContext = {
			...baseCtx(),
			cwd: tmpDir,
			spawnAgent: async (a) => {
				captured = a as Record<string, unknown>;
				return { content: "ok" };
			},
		};
		await agentTool.execute(
			{ prompt: "do X", subagent_type: "nonexistent" },
			ctx,
		);
		check(
			"registry wiring: unknown type => no allowedTools",
			captured?.allowedTools === undefined,
		);
		check(
			"registry wiring: unknown type => no disallowedTools",
			captured?.disallowedTools === undefined,
		);
		check(
			"registry wiring: unknown type => no agentInstructions",
			captured?.agentInstructions === undefined,
		);
		check(
			"registry wiring: unknown type => no isolation",
			captured?.isolation === undefined,
		);
	}

	// ── partial salvage: a capped/errored sub-agent still delivers its text ──
	// (the "max turns exceeded → all review work lost" black hole, fixed)
	{
		const mockProvider = (events: { type: string; [k: string]: unknown }[]): LLMProvider =>
			({
				type: "openai",
				model: "test",
				async *complete() {
					for (const e of events) yield e;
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
			}) as unknown as LLMProvider;
		const runnerDeps = (provider: LLMProvider) => ({
			provider,
			model: "test",
			maxTokens: 100,
			buildSystemPrompt: async () => "sys",
			baseRegistry: new ToolRegistry(),
			baseCtx: baseCtx(),
		});
		const capped = makeAgentRunner(
			runnerDeps(
				mockProvider([
					{ type: "text", content: "REVIEW: found 3 issues in src/x.ts" },
					{ type: "error", error: "max turns (40) exceeded" },
				]),
			),
		);
		const r = await capped.spawn({ prompt: "review x" });
		check(
			"salvage: partial text delivered, not an error",
			!r.isError && r.content.includes("found 3 issues"),
		);
		check("salvage: PARTIAL banner present", r.content.includes("PARTIAL"));
		const empty = makeAgentRunner(
			runnerDeps(mockProvider([{ type: "error", error: "boom" }])),
		);
		const r2 = await empty.spawn({ prompt: "x" });
		check(
			"salvage: no text → hard error preserved",
			Boolean(r2.isError) && r2.content.includes("sub-agent error"),
		);
	}

	// Cleanup registry and temp dir
	agentRegistry.load("/nonexistent");
	rmSync(tmpDir, { recursive: true, force: true });

	console.error(`\nsmoke-agent: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
