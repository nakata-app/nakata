import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession } from "../session/store.ts";
import { collectSessionLearningInputs } from "./production-context-learning.ts";

describe("production session provenance partitioning", () => {
  test("learns imported and later native turns under separate source labels", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-mixed-provenance-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-mixed-project-"));
    const mixed = createSession(cwd, home);
    appendMessage(mixed, { type: "user", content: "Imported user preference: keep imported patches focused." }, {
      importedFrom: "claude",
      externalSessionId: "external-42",
    });
    appendMessage(mixed, { type: "assistant", content: "foreign assistant text" }, {
      importedFrom: "claude",
      externalSessionId: "external-42",
    });
    appendMessage(mixed, { type: "user", content: "Later native preference: verify commands before completion." });

    const current = createSession(cwd, home);
    appendMessage(current, { type: "user", content: "current live turn is handled elsewhere" });

    const inputs = collectSessionLearningInputs(cwd, current.id, "project-a", home);
    expect(inputs.imported).toHaveLength(1);
    expect(inputs.imported[0]?.id).toBe("claude:external-42");
    expect(inputs.imported[0]?.text).toContain("Imported user preference");
    expect(inputs.imported[0]?.text).not.toContain("Later native preference");

    const historical = inputs.historical.find((input) => input.id === mixed.id);
    expect(historical?.text).toContain("Later native preference");
    expect(historical?.text).not.toContain("Imported user preference");
    expect(historical?.text).not.toContain("foreign assistant text");
  });

  test("malformed partial import metadata is not guessed into historical evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-bad-provenance-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-bad-project-"));
    const session = createSession(cwd, home);
    appendMessage(session, { type: "user", content: "Ambiguous source text must not be learned." }, {
      importedFrom: "claude",
    });
    const current = createSession(cwd, home);

    const inputs = collectSessionLearningInputs(cwd, current.id, "project-a", home);
    expect(inputs.imported).toEqual([]);
    expect(inputs.historical.some((input) => input.id === session.id)).toBe(false);
  });
});
