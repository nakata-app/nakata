import { expect, test } from "bun:test";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";

test("oversized live prompts skip adaptive inference before sanitization", async () => {
  let calls = 0;
  const result = await learnFromCompletedTurn(
    {
      model: {
        async infer() {
          calls += 1;
          return [];
        },
      },
    },
    {
      sessionId: "oversized-live",
      text: `token=${"x".repeat(128_001)}`,
    },
  );

  expect(result).toEqual({ triggered: false, candidates: [], observations: [] });
  expect(calls).toBe(0);
});
