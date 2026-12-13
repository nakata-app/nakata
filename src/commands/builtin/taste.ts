import { isAbsolute, resolve } from "node:path";
import type { CommandContext, CommandInput, LocalCommand } from "../types.ts";
import { learnExternalTasteBounded } from "../../corrections/external-taste-learning.ts";
import { defaultTastePath, exportTaste, importTaste } from "../../corrections/portability.ts";
import { harvestSessions } from "../../corrections/session-harvest.ts";
import { tasteAdaptive, tasteInspect, tasteReject, tasteStatus } from "../../corrections/taste-control.ts";
import type { CorrectionStoreOptions } from "../../corrections/types.ts";
import { sourceFromArg } from "../../session/external-import.ts";

function resolveArgPath(arg: string | undefined, cwd: string): string | undefined {
  if (!arg) return undefined;
  return isAbsolute(arg) ? arg : resolve(cwd, arg);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function executeTasteCommand(
  input: CommandInput,
  ctx: CommandContext,
  store: CorrectionStoreOptions = {},
): Promise<{ content: string; isError?: boolean }> {
  const action = input.args[0] ?? "status";

  if (action === "status") {
    try {
      const s = tasteStatus(store);
      return {
        content: [
          "Taste",
          `  adaptive     : ${s.adaptive ? "on" : "off"}`,
          `  active rules : ${s.active}`,
          `  candidates   : ${s.candidates}`,
          `  rejected     : ${s.rejected}`,
          `  default file : ${defaultTastePath(store.home)}`,
          "",
          "Usage: /taste inspect · /taste reject <id> [reason] · /taste adaptive <on|off> · /taste learn · /taste export [file] · /taste import <file>",
        ].join("\n"),
      };
    } catch (error) {
      return { content: `Taste status failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "inspect") {
    try {
      return { content: tasteInspect(store) };
    } catch (error) {
      return { content: `Inspect failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "reject") {
    const id = input.args[1];
    if (!id) return { content: "Usage: /taste reject <candidate-id> [reason]", isError: true };
    try {
      const candidate = tasteReject(id, input.args.slice(2).join(" ") || "rejected by user", store);
      return { content: `✓ Rejected taste candidate ${candidate.id}` };
    } catch (error) {
      return { content: `Reject failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "adaptive") {
    const value = input.args[1];
    if (value !== "on" && value !== "off") {
      return { content: "Usage: /taste adaptive <on|off>", isError: true };
    }
    try {
      return {
        content: `✓ Adaptive taste learning ${tasteAdaptive(value === "on", store) ? "enabled" : "disabled"}`,
      };
    } catch (error) {
      return { content: `Adaptive setting failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "export") {
    const path = resolveArgPath(input.args[1], ctx.cwd) ?? defaultTastePath(store.home);
    try {
      const r = exportTaste(path, store);
      return {
        content: [
          `✓ Taste exported: ${r.path}`,
          `  preferences written: ${r.exported}`,
          ...(r.skippedUnsafe ? [`  skipped by privacy filter: ${r.skippedUnsafe}`] : []),
        ].join("\n"),
      };
    } catch (error) {
      return { content: `Export failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "import") {
    const path = resolveArgPath(input.args[1], ctx.cwd);
    if (!path) return { content: "Usage: /taste import <file>", isError: true };
    try {
      const r = importTaste(path, store);
      return {
        content: [
          `✓ Taste imported (${r.total} records):`,
          `  added: ${r.imported} (active rules: ${r.promoted})`,
          ...(r.duplicate ? [`  already present: ${r.duplicate}`] : []),
          ...(r.skippedUnsafe ? [`  blocked by privacy filter: ${r.skippedUnsafe}`] : []),
          ...(r.skippedInvalid ? [`  invalid records: ${r.skippedInvalid}`] : []),
        ].join("\n"),
      };
    } catch (error) {
      return { content: `Import failed: ${errorMessage(error)}`, isError: true };
    }
  }

  if (action === "learn") {
    try {
      const external = sourceFromArg(input.args[1] ?? "");
      const s = external
        ? learnExternalTasteBounded(external, ctx.cwd, undefined, store.home)
        : harvestSessions({ cwd: ctx.cwd, home: store.home });
      return {
        content: [
          `✓ Learned coding taste from ${s.sessions} session${s.sessions === 1 ? "" : "s"}:`,
          `  messages scanned : ${s.messages}`,
          `  preferences found: ${s.evidence}`,
          `  new active rules : ${s.promoted}`,
        ].join("\n"),
      };
    } catch (error) {
      return { content: `Learn failed: ${errorMessage(error)}`, isError: true };
    }
  }

  return {
    content: "Usage: /taste [status|inspect|reject <id>|adaptive <on|off>|learn|export [file]|import <file>]",
    isError: true,
  };
}

export const tasteCommand: LocalCommand = {
  type: "local",
  name: "taste",
  description: "Inspect and control learned taste: status, inspect, reject, adaptive, learn, export, import.",
  execute: executeTasteCommand,
};
