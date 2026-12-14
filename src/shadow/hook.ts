// Shadow Universe, PostToolUse auto-capture hook.
//
// Hooks into ShadowUniverse; on every PostToolUse event it detects high-risk tool calls
// and auto-spawns K=2 shadows.
//
// Runs silently: on error it does not block the agent, it only logs.
// Settings: shadow.autoCapture = true gerektirir.

import type { ShadowUniverse } from "./engine.ts";
import { classifyToolCallStake } from "./world-forge.ts";
import type { ToolCall } from "../types/core.ts";

export interface ShadowHookPayload {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response?: unknown;
}

/**
 * Create a PostToolUse handler that auto-captures high-stake decisions
 * and spawns shadow explorations in the background.
 *
 * Returns a function suitable for use in the hook system's builtin dispatch.
 * Fires-and-forgets: shadows run in background, results are available
 * next turn via the prior feed (additionalContext injection).
 */
export function createShadowAutoCapture(
  universe: ShadowUniverse,
): (payload: ShadowHookPayload) => void {
  return (payload: ShadowHookPayload) => {
    const toolCall: ToolCall = {
      id: `auto_${Math.random().toString(36).slice(2, 10)}`,
      name: payload.tool_name,
      input: payload.tool_input,
    };

    const classification = classifyToolCallStake(toolCall);

    if (!classification.highStake) return;

    const domain = classification.domain ?? "general";
    const originalSummary = summarizeToolInput(payload.tool_name, payload.tool_input);

    // Generate 2 counterfactuals based on the domain
    const counterfactuals = generateCounterfactuals(
      domain,
      payload.tool_name,
      originalSummary,
    );

    if (counterfactuals.length === 0) return;

    // Fire-and-forget: shadows run in background, results land in regret ledger
    universe.spawn({
      domain,
      counterfactuals,
      maxShadows: 2,
      parentToolCall: toolCall,
    }).catch((err) => {
      // Silent failure, shadow capture never blocks the agent
      console.error(`[shadow auto-capture] spawn failed: ${err instanceof Error ? err.message : err}`);
    });
  };
}

// ---------------------------------------------------------------------------
// Counterfactual generation
// ---------------------------------------------------------------------------

function generateCounterfactuals(
  domain: string,
  toolName: string,
  summary: string,
): string[] {
  switch (domain) {
    case "pr":
      return [
        `What if the ${toolName} change to ${summary} introduces a subtle regression in edge case handling?`,
        `What if an alternative approach entirely avoids modifying this file, is there a cleaner architectural option?`,
      ];

    case "config":
      return [
        `What if this config change causes resource exhaustion (OOM, connection pool saturation) under production load?`,
        `What if the default value instead of this change would have been safer, is the change truly necessary?`,
      ];

    case "pricing":
      return [
        `What if this pricing decision triggers aggressive competitor response within 2 weeks?`,
        `What if customers in the top segment churn at 3x the expected rate due to this change?`,
      ];

    case "market":
      return [
        `What if the market timing is wrong, entering 3 months later would yield 2x better results?`,
        `What if a competitor is already positioned in this exact segment with stronger brand loyalty?`,
      ];

    case "general":
    default:
      return [
        `What if this ${toolName} action has unintended consequences in production?`,
        `What if doing nothing (status quo) is actually the better decision here?`,
      ];
  }
}

function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  if (name === "Edit" || name === "Write" || name === "MultiEdit") {
    const fp = typeof input.filePath === "string" ? input.filePath.split("/").pop() : "unknown";
    return fp ?? "unknown file";
  }
  if (name === "Bash") {
    const cmd = typeof input.command === "string" ? input.command : "?";
    return cmd.length > 40 ? cmd.slice(0, 40) + "..." : cmd;
  }
  return name;
}
