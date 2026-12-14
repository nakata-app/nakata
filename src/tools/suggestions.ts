// Svelka Suggestions tool — presents clickable follow-up suggestions.
//
// Renders 2-4 clickable cards
// with short labels and prompts. When the user selects one, the prompt
// is injected as the next user message (queued for the next turn boundary).
//
// Requires an OPTIONAL ctx.suggestions capability (wired by the entrypoint):
//   ctx.suggestions?(options: {
//     followups: { prompt: string; label: string }[];
//   }) => Promise<{ selected: string; injected: boolean }>
//
// When ctx.suggestions is absent (headless / non-interactive environments)
// the tool returns the followups as text without interactive selection.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

interface Followup {
  prompt: string;
  label: string;
}

function validateInput(input: Record<string, unknown>): { followups: Followup[] } | { error: string } {
  if (!Array.isArray(input.followups)) {
    return { error: "followups must be an array" };
  }
  const raw = input.followups as unknown[];
  if (raw.length < 1 || raw.length > 4) {
    return { error: `followups must contain 1-4 items, got ${raw.length}` };
  }
  const followups: Followup[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    if (f === null || typeof f !== "object") {
      return { error: `followups[${i}] must be an object` };
    }
    const fObj = f as Record<string, unknown>;
    if (typeof fObj.prompt !== "string" || !fObj.prompt.trim()) {
      return { error: `followups[${i}].prompt must be a non-empty string` };
    }
    if (typeof fObj.label !== "string" || !fObj.label.trim()) {
      return { error: `followups[${i}].label must be a non-empty string` };
    }
    followups.push({
      prompt: fObj.prompt.trim(),
      label: fObj.label.trim(),
    });
  }
  return { followups };
}

export const suggestionsTool: Tool = {
  name: "Suggestions",
  readOnly: true,
  description:
    "Present clickable follow-up suggestions to the user. Each suggestion " +
    "has a short display label and a prompt that is sent as the next user " +
    "message when clicked. Use this after completing a task to suggest " +
    "logical next steps. Keep suggestions short, goal-oriented (name the " +
    "outcome, not the steps), and varied (different angles on the work). " +
    "Maximum 4 suggestions.",
  inputSchema: {
    type: "object" as const,
    properties: {
      followups: {
        type: "array" as const,
        description:
          "2-4 follow-up suggestions. Each has a short label (display text) " +
          "and a prompt (the full user message sent when clicked).",
        items: {
          type: "object" as const,
          properties: {
            label: {
              type: "string" as const,
              description: "Short display label (max 40 chars)",
            },
            prompt: {
              type: "string" as const,
              description: "Full prompt text sent as user message when clicked",
            },
          },
          required: ["label", "prompt"],
        },
        minItems: 1,
        maxItems: 4,
      },
    },
    required: ["followups"],
  },

  async execute(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResultData> {
    const validated = validateInput(input);
    if ("error" in validated) {
      return { content: validated.error, isError: true };
    }

    const { followups } = validated;

    // Interactive mode: use the TUI capability
    if (ctx.suggestions) {
      try {
        const result = await ctx.suggestions({ followups });
        const selected = followups.find((f) => f.prompt === result.selected);
        const label = selected?.label ?? result.selected;
        return {
          content: result.injected
            ? `Follow-up selected and queued: "${label}"`
            : `Follow-up selected (not injected, headless mode): "${label}"`,
        };
      } catch {
        return { content: "Follow-up selection cancelled." };
      }
    }

    // Headless fallback: show the options as text
    const lines = [
      "Suggested follow-ups:",
      "",
      ...followups.map((f, i) => `  ${i + 1}. [${f.label}] ${f.prompt}`),
      "",
      "(Interactive mode not available — showing as text list)",
    ];
    return { content: lines.join("\n") };
  },
};
