import { expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("JSON Unicode-escaped secret member names cannot bypass adaptive privacy", () => {
  const input = [
    "{",
    '  "pass\\u0077ord": [',
    '    "opaque-escaped-json-secret-one",',
    '    "opaque-escaped-json-secret-two"',
    "  ],",
    '  "safe": "preserve deterministic reviews"',
    "}",
  ].join("\n");

  expect(adaptiveTextContainsSecret(input)).toBe(true);
  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-escaped-json-secret-one");
  expect(sanitized).not.toContain("opaque-escaped-json-secret-two");
  expect(sanitized).toContain('"safe": "preserve deterministic reviews"');
});

test("escaped secret keys work inline and through diff transport markers", () => {
  const input = [
    '"tok\\u0065n": "opaque-inline-escaped-secret"',
    "safeAfterInline: keep commits focused",
    '+"secr\\u0065t": {',
    '+  "value": "opaque-diff-escaped-secret"',
    "+}",
    "+safeAfterDiff: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-inline-escaped-secret");
  expect(sanitized).not.toContain("opaque-diff-escaped-secret");
  expect(sanitized).toContain("safeAfterInline: keep commits focused");
  expect(sanitized).toContain("+safeAfterDiff: keep verification explicit");
});

test("escaped non-secret JSON keys remain available to adaptive learning", () => {
  const input = [
    '"pref\\u0065rence": "keep outputs concise"',
    "safeSibling: preserve this line",
  ].join("\n");

  expect(adaptiveTextContainsSecret(input)).toBe(false);
  expect(sanitizeAdaptiveLearnerText(input)).toBe(input);
});
