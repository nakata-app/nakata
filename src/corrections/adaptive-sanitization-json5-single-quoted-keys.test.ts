import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive JSON5 single-quoted escaped key privacy", () => {
  test("drops a single-quoted unicode-escaped password member", () => {
    const input = [
      "{",
      "  'pass\\u0077ord': [",
      "    'single-quoted-private-value'",
      "  ],",
      "  safe: 'keep verification deterministic'",
      "}",
      "After object keep this safe line.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("single-quoted-private-value");
    expect(sanitized).toContain("After object keep this safe line.");
  });

  test("drops hex-escaped and code-point-escaped secret labels", () => {
    const input = [
      "'to\\x6ben': 'hex-private-value'",
      "'api\\u{00a0}key': 'codepoint-private-value'",
      "safe: Keep commits reviewable.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("hex-private-value");
    expect(sanitized).not.toContain("codepoint-private-value");
    expect(sanitized).toContain("safe: Keep commits reviewable.");
  });

  test("recognizes a single-quoted escaped explicit key", () => {
    const input = [
      "? 'pass\\u0077ord'",
      ": explicit-single-private-value",
      "safe: Preserve concise status updates.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("explicit-single-private-value");
    expect(sanitized).toContain("safe: Preserve concise status updates.");
  });
});
