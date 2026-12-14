import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSessionLearningBatch, markSessionLearningBatch, sessionLearningInputFromMessages } from "./session-learning.ts";

describe("session learning", () => {
  test("historical/imported batches are bounded and replay safe", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-"));
    const sessions = [{ id: "1", source: "imported_session" as const, text: "User repeatedly asks for minimal patches and verification before completion." }];
    const batch = buildSessionLearningBatch("cli", sessions, home);
    expect(batch?.source).toBe("imported_session");
    markSessionLearningBatch("cli", batch!, home);
    expect(buildSessionLearningBatch("cli", sessions, home)).toBeNull();
  });

  test("same session id is reprocessed when provider-visible user evidence changes", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-resumed-session-"));
    const initial = [{ id: "history-1", source: "historical_session" as const, text: "Prefer concise verification output." }];
    const first = buildSessionLearningBatch("historical:project-a", initial, home);
    expect(first).not.toBeNull();
    markSessionLearningBatch("historical:project-a", first!, home);
    expect(buildSessionLearningBatch("historical:project-a", initial, home)).toBeNull();

    const resumed = [{ id: "history-1", source: "historical_session" as const, text: "Prefer concise verification output.\n\nAlso keep patches small and reviewable." }];
    const changed = buildSessionLearningBatch("historical:project-a", resumed, home);
    expect(changed).not.toBeNull();
    expect(changed!.cursor).not.toBe(first!.cursor);
    expect(changed!.text).toContain("patches small and reviewable");
  });

  test("sliding windows do not replay already checkpointed sessions", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-sliding-session-"));
    const identity = "historical:project-a";
    const old = [
      { id: "history-2", source: "historical_session" as const, text: "Prefer deterministic verification." },
      { id: "history-1", source: "historical_session" as const, text: "Prefer small reviewable changes." },
    ];
    const first = buildSessionLearningBatch(identity, old, home)!;
    expect(first.sessionCount).toBe(2);
    markSessionLearningBatch(identity, first, home);

    const shifted = [
      { id: "history-3", source: "historical_session" as const, text: "Prefer concise status updates." },
      ...old,
    ];
    const next = buildSessionLearningBatch(identity, shifted, home)!;
    expect(next.sessionCount).toBe(1);
    expect(next.text).toContain("concise status updates");
    expect(next.text).not.toContain("deterministic verification");
    expect(next.text).not.toContain("small reviewable changes");
  });

  test("sessions beyond the batch budget remain eligible for later batches", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-overflow-session-"));
    const identity = "historical:project-overflow";
    const sessions = Array.from({ length: 6 }, (_, index) => ({
      id: `history-${index + 1}`,
      source: "historical_session" as const,
      text: `${index + 1}: ${"x".repeat(5_995)}`,
    }));

    const first = buildSessionLearningBatch(identity, sessions, home)!;
    expect(first.sessionCount).toBe(4);
    markSessionLearningBatch(identity, first, home);

    const second = buildSessionLearningBatch(identity, sessions, home)!;
    expect(second.sessionCount).toBe(2);
    expect(second.cursor).not.toBe(first.cursor);
    markSessionLearningBatch(identity, second, home);
    expect(buildSessionLearningBatch(identity, sessions, home)).toBeNull();
  });

  test("checkpointed first twenty sessions do not starve a later backlog", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-window-backlog-"));
    const identity = "historical:project-window";
    const sessions = Array.from({ length: 25 }, (_, index) => ({
      id: `history-${index + 1}`,
      source: "historical_session" as const,
      text: `Preference from session ${index + 1}.`,
    }));

    const first = buildSessionLearningBatch(identity, sessions, home)!;
    expect(first.sessionCount).toBe(20);
    expect(first.text).toContain("Preference from session 20.");
    expect(first.text).not.toContain("Preference from session 21.");
    markSessionLearningBatch(identity, first, home);

    const second = buildSessionLearningBatch(identity, sessions, home)!;
    expect(second.sessionCount).toBe(5);
    expect(second.text).toContain("Preference from session 21.");
    expect(second.text).toContain("Preference from session 25.");
    markSessionLearningBatch(identity, second, home);

    expect(buildSessionLearningBatch(identity, sessions, home)).toBeNull();
  });

  test("mixed provenance is rejected instead of relabeling evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-"));
    const sessions = [
      { id: "history-1", source: "historical_session" as const, text: "Historical user-authored preference." },
      { id: "import-1", source: "imported_session" as const, text: "Imported user-authored preference." },
    ];
    expect(buildSessionLearningBatch("cli", sessions, home)).toBeNull();
  });

  test("provider batch contains only sanitized user text and opaque session identity", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-privacy-"));
    const rawSessionId = "claude-private-session-123";
    const secret = `sk-${"a".repeat(28)}`;
    const genericSecret = "short-custom-password";
    const input = sessionLearningInputFromMessages(
      rawSessionId,
      "imported_session",
      [
        { type: "user", content: `Use ${secret} for this task, but keep future patches small and verified.` },
        { type: "user", content: `password=${genericSecret}` },
        { type: "assistant", content: "assistant-generated material must not become taste evidence" },
        { type: "system", content: "system-generated material must not become taste evidence" },
      ],
      "project-a",
    );

    expect(input).not.toBeNull();
    expect(input!.text).toContain("[redacted: secret]");
    expect(input!.text).not.toContain(secret);
    expect(input!.text).not.toContain(genericSecret);
    expect(input!.text).not.toContain("assistant-generated material");
    expect(input!.text).not.toContain("system-generated material");

    const batch = buildSessionLearningBatch("imported:project-a", [input!], home);
    expect(batch).not.toBeNull();
    expect(batch!.text).not.toContain(secret);
    expect(batch!.text).not.toContain(genericSecret);
    expect(batch!.text).not.toContain(rawSessionId);
    expect(batch!.text).toContain("[imported_session:");
  });
});
