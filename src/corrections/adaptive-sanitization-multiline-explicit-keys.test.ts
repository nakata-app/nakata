import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive multiline explicit YAML key privacy", () => {
  test("drops a multiline explicit password key and its value", () => {
    const input = [
      "?",
      "  password",
      ": multiline-explicit-private-value",
      "safe: Keep verification deterministic.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("password");
    expect(sanitized).not.toContain("multiline-explicit-private-value");
    expect(sanitized).toContain("safe: Keep verification deterministic.");
  });

  test("drops a property-prefixed escaped multiline explicit key", () => {
    const input = [
      "? !!str",
      '  "pass\\u0077ord"',
      ": tagged-multiline-private-value",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("tagged-multiline-private-value");
    expect(sanitized).not.toContain("pass\\u0077ord");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });

  test("tracks standalone key node properties before the semantic secret key", () => {
    const input = [
      "?",
      "  &credential",
      "  token # semantic key",
      ": anchored-multiline-private-value",
      "safe: Keep status updates concise.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("anchored-multiline-private-value");
    expect(sanitized).toContain("safe: Keep status updates concise.");
  });

  test("preserves a safe multiline explicit key instead of over-redacting it", () => {
    const input = [
      "?",
      "  preference",
      ": keep commits reviewable",
      "safeAfter: Keep verification explicit.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(false);
    expect(sanitized).toBe(input);
  });
});
