// Oracle, Organ 3 (Shadow Executor).
//
// Each shadow is a sub-agent. It runs with a shadow-specific tool set (read-only + sandbox Bash),
// the shadow sandbox profile, and a token/time budget.
//
// Reuses makeAgentRunner from src/agent/subagent.ts with shadow-specific:
// - Shadow tool set (Read, Grep, Glob, Bash, Task, no writes, no network)
// - Shadow sandbox (forgeShadowSandbox)
// - Divergence monitor (AbortSignal kills if confidence drops)

import { makeAgentRunner } from "../agent/subagent.ts";
import type { SpawnAgentDeps } from "../agent/subagent.ts";
import type { ToolContext } from "../tools/types.ts";
import type { ShadowSpec, OracleFinding } from "./types.ts";
import { buildShadowSystemPrompt } from "./world-forge.ts";
import type { ToolDefinition } from "../types/core.ts";

/** Shadow tool set, ONLY read-only analysis tools + sandboxed Bash. */
export const SHADOW_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "Task",
  "Skill",
  "NotebookRead",
]);

/** Tools explicitly excluded from shadow agents (even though they wouldn't be in set). */
export const SHADOW_EXCLUDED_TOOLS = new Set([
  "Edit", "Write", "MultiEdit", "NotebookEdit",
  "Agent", "SendMessage", "Zeus", "Nest", "Fleet", "Workflow",
  "AskUserQuestion", "SlashCommand",
  "WebFetch", "WebSearch", "BrowserScreenshot",
  "BashOutput", "KillBash",
  "EnterPlanMode", "ExitPlanMode",
  "EnterWorktree", "ExitWorktree",
  "Shadow", // recursion prevention
]);

/**
 * Build the shadow agent's system prompt. The counterfactual template is the
 * system prompt; standard tool-use instructions are discarded (shadows don't
 * need the full agent persona, just the counterfactual exploration prompt).
 */
async function buildShadowSystemPromptWrapper(
  shadowPrompt: string,
  _tools: ToolDefinition[],
): Promise<string> {
  return shadowPrompt;
}

/** Opsiyonel deps for shadow oracle execution. */
export interface OracleDeps {
  provider: SpawnAgentDeps["provider"];
  model: string;
  maxTokens: number;
  baseRegistry: SpawnAgentDeps["baseRegistry"];
  baseCtx: ToolContext;
  systemPromptBuilder?: (tools: ToolDefinition[]) => Promise<string>;
  maxTurns?: number;
  signal?: AbortSignal;
}

/**
 * Run a single shadow as a sub-agent.
 *
 * The shadow:
 * 1. Gets a shadow-only tool registry (SHADOW_TOOLS)
 * 2. Gets the counterfactual prompt as system prompt
 * 3. Gets a strict sandbox (forgeShadowSandbox applied via baseCtx.sandbox)
 * 4. Runs with token/time budget via AbortSignal
 *
 * Returns OracleFinding with text, error state, tokens used, and path.
 */
export async function runOracle(
  spec: ShadowSpec,
  deps: OracleDeps,
): Promise<OracleFinding> {
  const systemPrompt = buildShadowSystemPrompt(spec.counterfactual);
  const path: string[] = [];

  // Build shadow sub-registry, only SHADOW_TOOLS
  const { ToolRegistry } = await import("../tools/registry.ts");
  const subRegistry = new ToolRegistry();
  for (const t of deps.baseRegistry.all()) {
    if (SHADOW_TOOLS.has(t.name) && !SHADOW_EXCLUDED_TOOLS.has(t.name)) {
      subRegistry.register(t);
    }
  }
  // Build shadow context: inherit cwd/env, add shadow sandbox, NO orchestration tools
  const subCtx: ToolContext = {
    cwd: deps.baseCtx.cwd,
    env: deps.baseCtx.env,
    signal: deps.signal,
    readFileState: new Map(),
    sandbox: spec.sandbox,
  };

  const runner = makeAgentRunner({
    provider: deps.provider,
    model: deps.model,
    maxTokens: deps.maxTokens,
    buildSystemPrompt: (tools) => buildShadowSystemPromptWrapper(systemPrompt, tools),
    baseRegistry: subRegistry,
    baseCtx: subCtx,
    maxTurns: deps.maxTurns ?? 6,
    signal: deps.signal,
    onToolCall: (name) => {
      path.push(name);
    },
  });

  const result = await runner.spawn({
    prompt: `[SHADOW MISSION]\n${spec.counterfactual.description}\n\nExplore this counterfactual and report your findings. Focus on concrete, actionable insights.`,
    description: `shadow-${spec.id}`,
    subagentType: "shadow",
  });

  let content = result.content ?? "";

  // Strip the sub-agent resume header (subagent.ts prefixes every output with
  // "[sub-agent agent_N, resume with SendMessage(...)]"). For shadows that
  // header is dead weight: SendMessage is in SHADOW_EXCLUDED_TOOLS, so the
  // parent can never resume; it only pollutes findings and burns prior-feed
  // budget. Drop the first line when it matches the resume pattern.
  content = content.replace(/^\[sub-agent [^\]]+, resume with SendMessage\([^\]]*\)\]\s*\n?/, "");

  // Path is the shadow's real tool-call sequence (captured above), comparable
  // to the main agent's decision path. Fall back to prose extraction only when
  // the shadow reasoned without calling a tool.
  if (path.length === 0 && content) {
    path.push(...extractActions(content));
  }

  return {
    shadowId: spec.id,
    text: content,
    errored: result.isError === true,
    errorMsg: result.isError ? content : "",
    tokensUsed: estimateTokens(content),
    path,
  };
}

/** Extract action-like strings from oracle output for path hashing. */
function extractActions(text: string): string[] {
  const actions: string[] = [];
  // Extract tool-call patterns from the output
  const toolCallRe = /\[(?:Read|Grep|Glob|Bash|Task|Skill)\]\s*(.*?)(?:\n|$)/g;
  let match;
  while ((match = toolCallRe.exec(text)) !== null) {
    if (match[1]) actions.push(match[1].trim());
  }
  // Also capture key insights as "actions"
  const insightRe = /^[-*]\s+(.*?)$/gm;
  while ((match = insightRe.exec(text)) !== null) {
    if (match[1]) actions.push(`insight:${match[1].trim()}`);
  }
  // If no structured actions found, use first 3 sentences
  if (actions.length === 0) {
    const sentences = text.split(/[.!?]+/).filter((s) => s.trim().length > 5);
    actions.push(...sentences.slice(0, 3).map((s) => s.trim().slice(0, 80)));
  }
  return actions;
}

/** Rough token estimate from text length. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
