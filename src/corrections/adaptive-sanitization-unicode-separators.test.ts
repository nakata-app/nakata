import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive unicode secret-label separators", () => {
  test("drops literal non-breaking-space credential labels", () => {
    const input = [
      "api\u00a0key: nb-space-private-value",
      "client\u202fsecret: narrow-space-private-value",
      "safe: Keep verification deterministic.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("nb-space-private-value");
    expect(sanitized).not.toContain("narrow-space-private-value");
    expect(sanitized).toContain("safe: Keep verification deterministic.");
  });

  test("drops escaped JSON member names that decode to unicode-spaced labels", () => {
    const input = [
      '{',
      '  "api\\u00a0key": [',
      '    "escaped-nbsp-private-value"',
      '  ],',
      '  "safe": "Keep commits reviewable."',
      '}',
      "After JSON keep this safe line.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(adaptiveTextContainsSecret(input)).toBe(true);
    expect(sanitized).not.toContain("escaped-nbsp-private-value");
    expect(sanitized).toContain("After JSON keep this safe line.");
  });

  test("drops tab-separated credential labels", () => {
    const input = "aws\tsecret\taccess\tkey = tab-private-value\nKeep this safe preference.";
    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("tab-private-value");
    expect(sanitized).toContain("Keep this safe preference.");
  });
});
