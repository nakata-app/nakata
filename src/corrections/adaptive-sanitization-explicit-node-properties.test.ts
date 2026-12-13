import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive explicit-key node-property privacy", () => {
  test("drops a tagged explicit secret key and its value", () => {
    const input = [
      "? !!str password",
      ": tagged-private-value",
      "safe: Keep deterministic verification.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("tagged-private-value");
    expect(sanitized).toContain("safe: Keep deterministic verification.");
  });

  test("drops an anchored escaped explicit secret key", () => {
    const input = [
      '? &credential "pass\\u0077ord"',
      ": anchored-private-value",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("anchored-private-value");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });

  test("drops a URI-tagged escaped token key", () => {
    const input = [
      '? !<tag:yaml.org,2002:str> "\\U00000074oken"',
      ": uri-tag-private-value",
      "safe: Keep status updates concise.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("uri-tag-private-value");
    expect(sanitized).toContain("safe: Keep status updates concise.");
  });
});
