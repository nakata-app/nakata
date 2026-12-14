// RecordRefusal tool, agent calls this when consciously rejecting an approach.
// The agent provides: what was rejected and why. Svelka stores it permanently.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { appendRefusal } from "../refusal-ledger/store.ts";

export const recordRefusalTool: Tool = {
  name: "RecordRefusal",
  readOnly: false,
  description:
    "Record a conscious decision NOT to do something. Call this when you reject an approach, library, or design so future sessions can surface it. Fields: decision (what was rejected), reason (why), area (file/module/system, optional), revisitWhen (condition to reconsider, optional).",
  inputSchema: {
    type: "object",
    properties: {
      decision: {
        type: "string",
        description: "What was rejected. E.g. 'Use Redis for caching', 'Add retry logic here', 'Refactor auth module'.",
      },
      reason: {
        type: "string",
        description: "Why it was rejected. Be specific.",
      },
      area: {
        type: "string",
        description: "Which part of the codebase this applies to. E.g. 'src/auth/', 'payment flow', 'database layer'.",
      },
      revisitWhen: {
        type: "string",
        description: "Optional: condition under which this decision should be reconsidered. E.g. 'when user count exceeds 10k', 'after mobile launch'.",
      },
    },
    required: ["decision", "reason"],
  },
  async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResultData> {
    const decision = typeof input.decision === "string" ? input.decision : "";
    const reason = typeof input.reason === "string" ? input.reason : "";
    const area = typeof input.area === "string" ? input.area : undefined;
    const revisitWhen = typeof input.revisitWhen === "string" ? input.revisitWhen : undefined;

    if (!decision.trim() || !reason.trim()) {
      return { content: "RecordRefusal: decision and reason are required.", isError: true };
    }

    const record = appendRefusal({
      sessionId: "unknown",
      decision: decision.trim(),
      reason: reason.trim(),
      area: area?.trim(),
      revisitWhen: revisitWhen?.trim(),
    });

    const lines = [
      `[refusal #${String(record.seq).padStart(5, "0")}] recorded`,
      `  Decision: ${record.decision}`,
      `  Reason:   ${record.reason}`,
      record.area ? `  Area:     ${record.area}` : "",
      record.revisitWhen ? `  Revisit:  ${record.revisitWhen}` : "",
    ].filter(Boolean);

    return { content: lines.join("\n") };
  },
};
