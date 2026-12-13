// Shadow Tool, built-in tool for counterfactual exploration.
//
// Name: "Shadow"
// Usage: The agent calls this explicitly to explore "what-if" scenarios.
//
// Also integrates with the PostToolUse hook for auto-capture.

import type { Tool, ToolContext, ToolResultData } from "../tools/types.ts";
import type { ShadowDomain, SpawnInput } from "./types.ts";

export const shadowTool: Tool = {
  name: "Shadow",
  description: `Explore K counterfactual "what-if" scenarios in sandboxed sub-agents (Shadow Universe Engine).

Each counterfactual runs in a STRICT sandbox: no network, no file writes outside a per-shadow temp dir, project files read-only. The engine manages budget (max concurrent shadows, max per session, token/time limits per shadow), divergence detection (kills shadows that drift from reality), and exploration rewards (novelty scoring to prevent self-fulfilling prophecy).

Results are stored in the Regret Ledger at ~/.svelka/regret-ledger/ and fed back as priors in subsequent turns.

Use this when:
- Evaluating alternative PR approaches
- Stress-testing config changes
- Modeling pricing strategy outcomes
- Simulating market entry/competition scenarios
- Any high-stake decision with multiple viable alternatives

Domains: pr | config | pricing | market | general`,
  inputSchema: {
    type: "object",
    properties: {
      domain: {
        type: "string",
        enum: ["pr", "config", "pricing", "market", "general"],
        description: "The decision domain for counterfactual exploration.",
      },
      counterfactuals: {
        type: "array",
        items: { type: "string" },
        maxItems: 5,
        description: 'List of "what-if" scenario descriptions to explore (max 5). Each will spawn a sandboxed shadow agent.',
      },
      maxShadows: {
        type: "number",
        default: 3,
        maximum: 5,
        description: "Maximum concurrent shadows to spawn (default 3, max 5).",
      },
    },
    required: ["domain", "counterfactuals"],
  },
  readOnly: false,
  concurrencySafe: false,

  async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResultData> {
    const domain = input.domain as ShadowDomain;
    const counterfactuals = input.counterfactuals as string[];
    const maxShadows = (input.maxShadows as number) ?? 3;

    if (!counterfactuals || counterfactuals.length === 0) {
      return { content: "No counterfactuals provided. At least one 'what-if' scenario is required.", isError: true };
    }

    if (!ctx.shadowUniverse) {
      return { content: "Shadow Universe Engine is not available. Enable it in settings (shadow.enabled = true).", isError: true };
    }

    const spawnInput: SpawnInput = {
      domain,
      counterfactuals,
      maxShadows,
    };

    const reports = await ctx.shadowUniverse.spawn(spawnInput);

    if (reports.length === 0) {
      return { content: "Shadow budget exhausted (max total shadows per session reached). No new shadows spawned." };
    }

    if (reports.length === 1 && reports[0].killed && reports[0].killReason === "shadow engine disabled") {
      return { content: reports[0].finding, isError: true };
    }

    // Format results
    const parts: string[] = [
      `# Shadow Universe Exploration, ${domain}`,
      `${reports.length} of ${counterfactuals.length} shadow${reports.length !== 1 ? "s" : ""} spawned.\n`,
    ];

    for (const r of reports) {
      parts.push(`## ${r.killed ? "💀" : "🔮"} ${r.counterfactual.description}`);
      parts.push(`Confidence: ${Math.round(r.confidence * 100)}% | Exploration: ${Math.round(r.explorationReward * 100)}%`);
      if (r.killed) parts.push(`*Killed: ${r.killReason ?? "unknown"}*`);
      parts.push(`\n${r.finding}\n`);
    }

    // Append prior feed if we got useful data
    const liveReports = reports.filter((r) => !r.killed || r.confidence > 0);
    if (liveReports.length > 0) {
      parts.push(`---`);
      parts.push(`${liveReports.length} shadow finding(s) stored in regret ledger for future prior injection.`);
    }

    return { content: parts.join("\n") };
  },
};
