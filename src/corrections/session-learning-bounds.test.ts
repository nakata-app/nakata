import { expect, test } from "bun:test";
import { sessionLearningInputFromMessages } from "./session-learning.ts";

test("historical session aggregation is tail-bounded before large transcript joins", () => {
  const oversizedCredential = `token=${"z".repeat(64_001)}`;
  const olderPreference = `Prefer reviewable patches. ${"a".repeat(5_000)}`;
  const latestPreference = `Prefer deterministic verification. ${"b".repeat(4_000)}`;

  const input = sessionLearningInputFromMessages(
    "history-large",
    "historical_session",
    [
      { type: "user", content: olderPreference },
      { type: "user", content: oversizedCredential },
      { type: "assistant", content: "assistant text must remain excluded" },
      { type: "user", content: latestPreference },
    ],
    "project-large",
  );

  expect(input).not.toBeNull();
  expect(input!.text.length).toBeLessThanOrEqual(6_000);
  expect(input!.text).toContain("Prefer deterministic verification.");
  expect(input!.text).not.toContain("token=");
  expect(input!.text).not.toContain("z".repeat(128));
  expect(input!.text).not.toContain("assistant text must remain excluded");
});

test("malformed persisted user content cannot wedge adaptive session learning", () => {
  const input = sessionLearningInputFromMessages(
    "history-malformed",
    "historical_session",
    [
      { type: "user", content: 42, timestamp: "2026-01-01T00:00:00Z" } as any,
      { type: "assistant", content: "ignore assistant text" },
      { type: "user", content: "Prefer focused commits and explicit verification." },
    ],
    "project-malformed",
  );

  expect(input).not.toBeNull();
  expect(input!.text).toBe("Prefer focused commits and explicit verification.");
});
