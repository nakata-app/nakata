import { expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("apostrophes and quotes embedded in YAML flow plain scalars do not extend secret continuation", () => {
  const input = [
    "secret: [can't-close-me]",
    "safeAfterApostrophe: preserve this sibling",
    'token: [release-v"2] ',
    "safeAfterEmbeddedQuote: preserve this sibling too",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("can't-close-me");
  expect(sanitized).not.toContain('release-v"2');
  expect(sanitized).toContain("safeAfterApostrophe: preserve this sibling");
  expect(sanitized).toContain("safeAfterEmbeddedQuote: preserve this sibling too");
});

test("hash characters embedded in YAML flow plain scalars are data, not comments", () => {
  const input = [
    "password: [opaque#fragment]",
    "safeAfterHash: preserve deterministic review guidance",
    "+secret: [diff#fragment]",
    "+safeAfterDiffHash: preserve explicit verification guidance",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque#fragment");
  expect(sanitized).not.toContain("diff#fragment");
  expect(sanitized).toContain("safeAfterHash: preserve deterministic review guidance");
  expect(sanitized).toContain("+safeAfterDiffHash: preserve explicit verification guidance");
});

test("real YAML flow comments and quoted scalars still keep bracket-shaped content private", () => {
  const input = [
    "credentials: [ # ] is comment text",
    '  "opaque-secret ] still quoted",',
    '  "opaque-secret-two"',
    "]",
    "safeAfterRealSyntax: preserve bounded continuation",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-secret ] still quoted");
  expect(sanitized).not.toContain("opaque-secret-two");
  expect(sanitized).toContain("safeAfterRealSyntax: preserve bounded continuation");
});
