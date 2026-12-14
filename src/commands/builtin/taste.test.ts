import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext, CommandInput } from "../types.ts";
import { CorrectionCompiler } from "../../corrections/compiler.ts";
import { readCorrectionState } from "../../corrections/store.ts";
import { executeTasteCommand, tasteCommand } from "./taste.ts";

function context(cwd: string): CommandContext {
  return {
    cwd,
    sessionId: "command-session",
    sessionPath: join(cwd, "session.jsonl"),
    model: "test-model",
    settings: {},
    toolNames: [],
    commands: [],
  };
}

function input(...args: string[]): CommandInput {
  return { args, raw: `/taste ${args.join(" ")}`.trim() };
}

describe("/taste command integration", () => {
  test("is a local command and adaptive on/off is reflected by status", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-command-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-command-cwd-"));
    expect(tasteCommand.type).toBe("local");

    const off = await executeTasteCommand(input("adaptive", "off"), context(cwd), { home });
    expect(off.isError).toBeUndefined();
    expect(off.content).toContain("disabled");
    expect((await executeTasteCommand(input("status"), context(cwd), { home })).content).toContain("adaptive     : off");

    const on = await executeTasteCommand(input("adaptive", "on"), context(cwd), { home });
    expect(on.content).toContain("enabled");
    expect((await executeTasteCommand(input("status"), context(cwd), { home })).content).toContain("adaptive     : on");
  });

  test("reject accepts an unambiguous short candidate id", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-command-reject-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-command-cwd-"));
    const observed = new CorrectionCompiler({ home }).observe({
      sessionId: "user-session",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "verification",
      statement: "Verify changes before claiming completion.",
      verified: true,
      outcome: "accepted",
    });
    const id = observed.candidate!.id;
    const result = await executeTasteCommand(input("reject", id.slice(0, 10), "user", "changed", "preference"), context(cwd), { home });
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(id);
    expect(readCorrectionState({ home }).candidates.find((candidate) => candidate.id === id)?.status).toBe("rejected");
  });

  test("learn without an external source stays deterministic and model-free", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-command-learn-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-command-empty-project-"));
    const result = await executeTasteCommand(input("learn"), context(cwd), { home });
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("Learned coding taste from 0 sessions");
    expect(result.content).toContain("messages scanned : 0");
  });

  test("export and import use the injected store rather than the ambient home", async () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-command-export-"));
    const targetHome = mkdtempSync(join(tmpdir(), "taste-command-import-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-command-portability-"));
    new CorrectionCompiler({ home: sourceHome }).observe({
      sessionId: "export-session",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "workflow",
      statement: "Prefer small reviewable changes.",
      verified: true,
      outcome: "accepted",
    });

    const exported = await executeTasteCommand(input("export", "taste.json"), context(cwd), { home: sourceHome });
    expect(exported.isError).toBeUndefined();
    expect(existsSync(join(cwd, "taste.json"))).toBe(true);

    const imported = await executeTasteCommand(input("import", "taste.json"), context(cwd), { home: targetHome });
    expect(imported.isError).toBeUndefined();
    expect(imported.content).toContain("added: 1");
    expect(readCorrectionState({ home: targetHome }).candidates.some((candidate) => candidate.statement === "Prefer small reviewable changes." && candidate.status === "promoted")).toBe(true);
  });

  test("invalid subcommands fail with usage without touching learner/provider paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-command-invalid-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-command-cwd-"));
    const result = await executeTasteCommand(input("unknown"), context(cwd), { home });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Usage: /taste");
  });
});
