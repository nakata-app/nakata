import { expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("YAML x/U escaped secret keys are decoded before privacy classification", () => {
  const input = [
    '"pass\\x77ord": [',
    '  "opaque-yaml-x-secret"',
    "]",
    "safeAfterX: keep reviews deterministic",
    '"\\U00000074oken": {',
    '  value: "opaque-yaml-U-secret"',
    "}",
    "safeAfterU: keep commits focused",
  ].join("\n");

  expect(adaptiveTextContainsSecret(input)).toBe(true);
  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-yaml-x-secret");
  expect(sanitized).not.toContain("opaque-yaml-U-secret");
  expect(sanitized).toContain("safeAfterX: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterU: keep commits focused");
});

test("escaped YAML explicit secret keys keep block values private", () => {
  const input = [
    '? "pass\\x77ord"',
    ": |",
    "  opaque-explicit-escaped-secret-one",
    "  opaque-explicit-escaped-secret-two",
    "safeAfterExplicitEscape: keep verification explicit",
    "items:",
    '  - ? "\\U00000074oken"',
    "    : opaque-nested-explicit-escaped-secret",
    "    safeNestedSibling: preserve nested sibling",
  ].join("\n");

  expect(adaptiveTextContainsSecret(input)).toBe(true);
  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-explicit-escaped-secret-one");
  expect(sanitized).not.toContain("opaque-explicit-escaped-secret-two");
  expect(sanitized).not.toContain("opaque-nested-explicit-escaped-secret");
  expect(sanitized).toContain("safeAfterExplicitEscape: keep verification explicit");
  expect(sanitized).toContain("safeNestedSibling: preserve nested sibling");
});

test("non-secret YAML escaped keys remain available", () => {
  const input = [
    '"pref\\x65rence": "keep outputs concise"',
    "safeSibling: preserve this line",
  ].join("\n");
  expect(adaptiveTextContainsSecret(input)).toBe(false);
  expect(sanitizeAdaptiveLearnerText(input)).toBe(input);
});
