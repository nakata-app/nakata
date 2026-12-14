import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive JSON5 bare escaped key privacy", () => {
  test("drops an unquoted unicode-escaped password key and its flow value", () => {
    const input = [
      "{",
      "  pass\\u0077ord: [",
      '    "bare-escaped-private-value"',
      "  ],",
      "  safe: 'keep verification deterministic'",
      "}",
      "After object keep this safe line.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("bare-escaped-private-value");
    expect(sanitized).toContain("After object keep this safe line.");
  });

  test("drops escaped separators in an unquoted secret label", () => {
    const input = [
      "api\\u005fkey: {",
      "  nested: 'underscore-private-value'",
      "}",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("underscore-private-value");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });

  test("drops an unquoted secret key that begins with an escape", () => {
    const input = [
      "\\u0074oken: 'leading-escape-private-value'",
      "safe: Keep status updates concise.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("leading-escape-private-value");
    expect(sanitized).toContain("safe: Keep status updates concise.");
  });

  test("preserves a bare escaped key that decodes to a non-secret label", () => {
    const input = [
      "pass\\u0078ord: ordinary-value",
      "safe: Keep verification explicit.",
    ].join("\n");

    expect(adaptiveTextContainsSecret(input)).toBe(false);
    expect(sanitizeAdaptiveLearnerText(input)).toBe(input);
  });
});
