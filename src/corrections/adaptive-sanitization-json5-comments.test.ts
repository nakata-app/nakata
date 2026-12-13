import { describe, expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive JSON5 line-comment privacy", () => {
  test("does not let a bracket inside a line comment close a secret flow value", () => {
    const input = [
      "password: [",
      "  // ] fake close must be non-structural",
      '  "json5-private-value",',
      "]",
      "safe: Keep verification deterministic.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("json5-private-value");
    expect(sanitized).not.toContain("fake close");
    expect(sanitized).toContain("safe: Keep verification deterministic.");
  });

  test("does not let a brace inside a line comment close a secret object", () => {
    const input = [
      "api_key: {",
      "  // } another fake close",
      '  nested: "json5-object-private-value"',
      "}",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("json5-object-private-value");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });

  test("keeps comment-like text inside a quoted secret value non-structural", () => {
    const input = [
      "token: [",
      '  "https://private.example/]/still-inside-string",',
      '  "second-private-value"',
      "]",
      "safe: Keep this line.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("second-private-value");
    expect(sanitized).toContain("safe: Keep this line.");
  });
});
