import type { LocalCommand } from "../types.ts";
import { readChain, readState } from "../../proof-chain/store.ts";
import { receiptLabel, verifyChain } from "../../proof-chain/chain.ts";

export const proofCommand: LocalCommand = {
  type: "local",
  name: "proof",
  description: "Show commit proof chain (provenance, receipts, verify).",
  async execute(input, _ctx) {
    const chain = readChain();
    const state = readState();

    if (input.args[0] === "report") {
      // Tek ekranda: zincir dogrulamasi, son receipt, pending ops, kalan riskler.
      const verification = verifyChain(chain);
      const last = chain[chain.length - 1];
      const risks: string[] = [];
      if (chain.length === 0) {
        risks.push("No receipts exist yet, so there is no committed proof to inspect.");
      } else if (!verification.valid) {
        risks.push(`Proof chain verification failed at #${verification.failAt} (expected ${verification.expected}, got ${verification.got}).`);
      }
      if (state.pendingOps.length > 0) {
        risks.push(`${state.pendingOps.length} pending ops are not committed into a receipt yet.`);
      }
      risks.push("This report proves receipt integrity, not runtime behavior or test success.");
      const lines = [
        "Proof Report",
        `  chain       ${chain.length} receipts, ${state.totalCommits} commits, ${state.totalOps} ops`,
        `  verify      ${chain.length === 0 ? "n/a (empty chain)" : verification.valid ? `VALID (${verification.total} receipts)` : "FAILED"}`,
        last ? `  last        ${receiptLabel(last)}` : "",
        `  pending     ${state.pendingOps.length} ops`,
        "  risks:",
        ...risks.map((r) => `    - ${r}`),
      ].filter(Boolean);
      return { content: lines.join("\n") };
    }

    if (input.args[0] === "inspect") {
      const seqFlagIdx = input.args.indexOf("--seq");
      const rawSeq = seqFlagIdx !== -1 ? input.args[seqFlagIdx + 1] : input.args[1];
      if (!rawSeq) return { content: "Usage: /proof inspect <seq> | /proof inspect --seq <seq>" };
      const seq = parseInt(rawSeq, 10);
      const r = chain.find((r) => r.seq === seq);
      if (!r) return { content: `Receipt #${String(seq).padStart(6, "0")} not found.` };
      const lines = [
        receiptLabel(r),
        `  commit      ${r.commitHash}`,
        `  prev proof  ${r.prevProofHash.slice(0, 16)}...`,
        `  diff hash   ${r.diffHash.slice(0, 16)}...`,
        `  proof hash  ${r.hash.slice(0, 16)}...`,
        r.provenance?.model ? `  model       ${r.provenance.model}` : "",
        r.provenance?.provider ? `  provider    ${r.provenance.provider}` : "",
        r.provenance?.userPromptHash ? `  prompt      ${r.provenance.userPromptHash.slice(0, 12)}...` : "",
        `  session     ${r.sessionId}`,
      ].filter(Boolean);
      return { content: lines.join("\n") };
    }

    if (input.args[0] === "last") {
      const lastFlagIdx = input.args.indexOf("--last");
      const rawN = lastFlagIdx !== -1 ? input.args[lastFlagIdx + 1] : input.args[1];
      const n = parseInt(rawN ?? "5", 10);
      const tail = chain.slice(-n);
      if (tail.length === 0) return { content: "No receipts yet. Commit via the agent to generate the first proof." };
      return { content: tail.map(r => receiptLabel(r)).join("\n") };
    }

    // Default: status
    const lines = [
      `Proof Chain, ${chain.length} receipts, ${state.totalCommits} commits, ${state.totalOps} ops`,
      state.pendingOps.length > 0 ? `Pending: ${state.pendingOps.length} ops (not yet committed)` : "",
      chain.length > 0 ? `Last: ${receiptLabel(chain[chain.length - 1])}` : "",
      chain.length > 0 ? "" : "No receipts yet. Type /proof last to see recent.",
      "Commands: /proof report | /proof last [N] | /proof inspect <seq>",
    ].filter(Boolean);
    return { content: lines.join("\n") };
  },
};
