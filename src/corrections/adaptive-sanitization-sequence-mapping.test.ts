import { expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("nested YAML sequence mappings keep secret continuations private without swallowing siblings", () => {
  const input = [
    "items:",
    "  - password: opaque-sequence-mapping-secret-one",
    "      opaque-sequence-mapping-secret-two",
    "    safeSibling: preserve nested sibling",
    "safeOutside: keep reviews deterministic",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-sequence-mapping-secret-one");
  expect(sanitized).not.toContain("opaque-sequence-mapping-secret-two");
  expect(sanitized).toContain("safeSibling: preserve nested sibling");
  expect(sanitized).toContain("safeOutside: keep reviews deterministic");
});

test("explicit secret keys inside nested YAML sequences are recognized and bounded", () => {
  const input = [
    "items:",
    "  - ? token",
    "    : opaque-explicit-sequence-secret-one",
    "      opaque-explicit-sequence-secret-two",
    "    safeExplicitSibling: preserve explicit sibling",
    "safeAfterExplicitSequence: keep commits focused",
  ].join("\n");

  expect(adaptiveTextContainsSecret(input)).toBe(true);
  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-explicit-sequence-secret-one");
  expect(sanitized).not.toContain("opaque-explicit-sequence-secret-two");
  expect(sanitized).toContain("safeExplicitSibling: preserve explicit sibling");
  expect(sanitized).toContain("safeAfterExplicitSequence: keep commits focused");
});
