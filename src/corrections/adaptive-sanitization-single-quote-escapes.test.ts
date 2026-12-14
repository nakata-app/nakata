import { describe, expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive single-quoted flow escape privacy", () => {
  test("does not let a delimiter after an escaped apostrophe close a secret array", () => {
    const input = [
      "password: [",
      "  'it\\'s ] still inside the JSON5 string',",
      "  'second-private-value'",
      "]",
      "safe: Keep verification deterministic.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("second-private-value");
    expect(sanitized).not.toContain("still inside");
    expect(sanitized).toContain("safe: Keep verification deterministic.");
  });

  test("does not let a brace after an escaped apostrophe close a secret object", () => {
    const input = [
      "api_key: {",
      "  value: 'don\\'t } close early',",
      "  nested: 'object-private-value'",
      "}",
      "safe: Preserve reviewable commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("object-private-value");
    expect(sanitized).toContain("safe: Preserve reviewable commits.");
  });

  test("keeps YAML doubled single quotes inside the quoted scalar", () => {
    const input = [
      "token: [",
      "  'don''t ] close early',",
      "  'yaml-private-value'",
      "]",
      "safe: Keep this line.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("yaml-private-value");
    expect(sanitized).toContain("safe: Keep this line.");
  });
});
