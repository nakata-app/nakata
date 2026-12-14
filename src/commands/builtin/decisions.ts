import type { LocalCommand } from "../types.ts";
import { readLedger, readState, appendRefusal } from "../../refusal-ledger/store.ts";

function formatDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function formatRecord(r: ReturnType<typeof readLedger>[number]): string {
  const lines = [
    `#${String(r.seq).padStart(5, "0")}  [${formatDate(r.timestamp)}]  ${r.decision}`,
    `  Reason: ${r.reason}`,
  ];
  if (r.area) lines.push(`  Area: ${r.area}`);
  if (r.revisitWhen) lines.push(`  Revisit when: ${r.revisitWhen}`);
  return lines.join("\n");
}

export const decisionsCommand: LocalCommand = {
  type: "local",
  name: "decisions",
  description: "View or record conscious decisions NOT to do something. Surfaces past refusals so future sessions don't re-litigate them.",
  async execute(input, ctx) {
    const args = input.args;

    // /decisions record <decision> -- <reason>
    if (args[0] === "record") {
      const rest = args.slice(1).join(" ");
      const sepIdx = rest.indexOf(" -- ");
      if (sepIdx === -1) {
        return {
          content: [
            "Usage: /decisions record <decision> -- <reason>",
            "Example: /decisions record 'Use Redis' -- 'ops complexity, single server'",
          ].join("\n"),
        };
      }
      const decision = rest.slice(0, sepIdx).trim();
      const reason = rest.slice(sepIdx + 4).trim();
      if (!decision || !reason) {
        return { content: "Both decision and reason are required.", isError: true };
      }
      const record = appendRefusal({ sessionId: ctx.sessionId ?? "unknown", decision, reason });
      return { content: `[refusal #${String(record.seq).padStart(5, "0")}] recorded: "${decision}"` };
    }

    // /decisions search <term>
    if (args[0] === "search" && args[1]) {
      const term = args.slice(1).join(" ").toLowerCase();
      const matches = readLedger().filter(
        r => r.decision.toLowerCase().includes(term) || r.reason.toLowerCase().includes(term),
      );
      if (matches.length === 0) return { content: `No refusals matching "${term}".` };
      return { content: matches.map(formatRecord).join("\n---\n") };
    }

    // /decisions (default: list all)
    const ledger = readLedger();
    const state = readState();

    if (ledger.length === 0) {
      return {
        content: [
          "No refusals recorded yet.",
          "",
          "Record one: /decisions record <what was rejected> -- <why>",
          "Or the agent can call RecordRefusal() tool directly.",
        ].join("\n"),
      };
    }

    const header = `Refusal Ledger, ${state.totalRefusals} decision(s)`;
    const body = ledger
      .slice(-20)
      .reverse()
      .map(formatRecord)
      .join("\n---\n");

    return {
      content: [
        header,
        "─".repeat(40),
        body,
        "",
        "Commands: /decisions record <x> -- <why> | /decisions search <term>",
      ].join("\n"),
    };
  },
};
