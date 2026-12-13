import { describe, expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive JSON5 block-comment privacy", () => {
  test("tracks multiline block comments without accepting fake closing delimiters", () => {
    const input = [
      "password: [",
      "  /* ] fake array close",
      "     } fake object close */",
      '  "block-comment-private-value"',
      "]",
      "safe: Keep verification deterministic.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("block-comment-private-value");
    expect(sanitized).not.toContain("fake array close");
    expect(sanitized).toContain("safe: Keep verification deterministic.");
  });

  test("ignores fake delimiters inside an inline block comment", () => {
    const input = [
      "api_token: {",
      "  /* } ] */ nested: {",
      '    value: "inline-block-private-value"',
      "  }",
      "}",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("inline-block-private-value");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });
});
