// Svelka GetProofReceipt tool, read chain receipts.
// Model can request: all receipts, last N, by seq, or count.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { readChain, readState } from "../proof-chain/store.ts";
import { receiptLabel } from "../proof-chain/chain.ts";

export const getProofReceiptTool: Tool = {
  name: "GetProofReceipt",
  description:
    "Read the commit proof chain receipts. The proof chain is a cryptographically " +
    "linked Blake3 hash chain where each git commit gets a numbered, verifiable " +
    "receipt. Use to verify what operations led to which commits.",
  inputSchema: {
    type: "object",
    properties: {
      seq: {
        type: "number",
        description: "Get a specific receipt by sequence number (e.g. 42 for #000042).",
      },
      last: {
        type: "number",
        description: "Get the last N receipts (default 5 if no other params).",
      },
      count: {
        type: "boolean",
        description: "Return only the total count of receipts.",
      },
    },
    additionalProperties: false,
  },
  readOnly: true,

  async execute(
    input: Record<string, unknown>,
    _ctx: ToolContext,
  ): Promise<ToolResultData> {
    const seq = typeof input.seq === "number" ? input.seq : undefined;
    const last = typeof input.last === "number" ? input.last : undefined;
    const count = input.count === true;

    const chain = readChain();
    const state = readState();

    if (count) {
      return {
        content: `${chain.length} receipts (${state.totalCommits} commits, ${state.totalOps} total ops)`,
      };
    }

    if (seq !== undefined) {
      const r = chain.find((r) => r.seq === seq);
      if (!r) {
        return {
          content: `Receipt #${String(seq).padStart(6, "0")} not found.`,
          isError: true,
        };
      }
      return { content: receiptLabel(r) };
    }

    const n = last ?? 5;
    const tail = chain.slice(-n);
    if (tail.length === 0) {
      return { content: "No receipts yet. Make a git commit to generate the first one." };
    }

    const lines = tail.map((r) => receiptLabel(r));
    return { content: lines.join("\n") };
  },
};
