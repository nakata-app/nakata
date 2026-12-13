import { expect, test } from "bun:test";
import { learnExternalTasteBounded, type ExternalTasteLearningDeps } from "./external-taste-learning.ts";

test("external manual learning skips oversized and non-user records before observer work", () => {
  let observerCalls = 0;
  const seenTexts: string[] = [];
  const deps: ExternalTasteLearningDeps = {
    listExternalSessions: (() => [{
      source: "claude",
      id: "external-1",
      path: "unused",
      mtimeMs: 0,
      messages: [
        { role: "user", content: "x".repeat(5_000) },
        { role: "assistant", content: "assistant content must not be learned" },
        { role: "user", content: "prefer concise responses" },
      ],
    }]) as ExternalTasteLearningDeps["listExternalSessions"],
    observeCorrectionPrompt: ((input: { text: string }) => {
      observerCalls += 1;
      seenTexts.push(input.text);
      return { kind: "saved", label: "concise responses", scope: "personal", message: "saved" };
    }) as ExternalTasteLearningDeps["observeCorrectionPrompt"],
  };

  const result = learnExternalTasteBounded("claude", "/project", undefined, undefined, deps);

  expect(observerCalls).toBe(1);
  expect(seenTexts).toEqual(["prefer concise responses"]);
  expect(result).toEqual({ sessions: 1, messages: 1, evidence: 1, promoted: 0 });
});

test("external manual learning forwards the selected correction store home", () => {
  let seenHome: string | undefined;
  const deps: ExternalTasteLearningDeps = {
    listExternalSessions: (() => [{
      source: "codex",
      id: "external-2",
      path: "unused",
      mtimeMs: 0,
      messages: [{ role: "user", content: "prefer short answers" }],
    }]) as ExternalTasteLearningDeps["listExternalSessions"],
    observeCorrectionPrompt: ((input: { home?: string }) => {
      seenHome = input.home;
      return { kind: "learned", label: "short answers", scope: "personal", message: "learned" };
    }) as ExternalTasteLearningDeps["observeCorrectionPrompt"],
  };

  const result = learnExternalTasteBounded("codex", "/project", undefined, "/runtime-home", deps);

  expect(seenHome).toBe("/runtime-home");
  expect(result).toEqual({ sessions: 1, messages: 1, evidence: 1, promoted: 1 });
});
