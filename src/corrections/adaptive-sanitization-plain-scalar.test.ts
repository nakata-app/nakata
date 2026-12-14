import { expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("inline YAML plain credential scalars keep indented continuation lines private", () => {
  const input = [
    "password: opaque-plain-secret-one",
    "  opaque-plain-secret-two",
    "  opaque-plain-secret-three",
    "safeAfterPlain: keep reviews deterministic",
    "token: !str opaque-tagged-plain-secret-one",
    "  opaque-tagged-plain-secret-two",
    "safeAfterTaggedPlain: keep commits focused",
    "+secret: opaque-diff-plain-secret-one",
    "+  opaque-diff-plain-secret-two",
    "+safeAfterDiffPlain: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-plain-secret-one",
    "opaque-plain-secret-two",
    "opaque-plain-secret-three",
    "opaque-tagged-plain-secret-one",
    "opaque-tagged-plain-secret-two",
    "opaque-diff-plain-secret-one",
    "opaque-diff-plain-secret-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterPlain: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterTaggedPlain: keep commits focused");
  expect(sanitized).toContain("+safeAfterDiffPlain: keep verification explicit");
});

test("explicit YAML mapping plain values keep their continuation private", () => {
  const input = [
    "? credentials",
    ": opaque-explicit-plain-secret-one",
    "  opaque-explicit-plain-secret-two",
    "safeAfterExplicitPlain: keep retries bounded",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-explicit-plain-secret-one");
  expect(sanitized).not.toContain("opaque-explicit-plain-secret-two");
  expect(sanitized).toContain("safeAfterExplicitPlain: keep retries bounded");
});
