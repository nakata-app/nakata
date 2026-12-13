import { expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("YAML flow comments cannot terminate secret containers early", () => {
  const input = [
    "secret: [ # ] is comment text, not a closing delimiter",
    "  opaque-comment-array-secret",
    "]",
    "safeAfterArrayComment: keep reviews deterministic",
    "credentials: { # } is also only comment text",
    "  value: opaque-comment-object-secret",
    "}",
    "safeAfterObjectComment: keep commits focused",
    "+token: [ # ] diff comment cannot close the flow",
    '+  "opaque-diff-comment-secret"',
    "+]",
    "+safeAfterDiffComment: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-comment-array-secret",
    "opaque-comment-object-secret",
    "opaque-diff-comment-secret",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterArrayComment: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterObjectComment: keep commits focused");
  expect(sanitized).toContain("+safeAfterDiffComment: keep verification explicit");
});

test("hash characters inside quoted flow scalars remain non-comment data", () => {
  const input = [
    "secret: [",
    '  "literal # ] text must stay quoted",',
    '  "opaque-quoted-flow-secret"',
    "]",
    "safeAfterQuotedHash: keep retries bounded",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  expect(sanitized).not.toContain("opaque-quoted-flow-secret");
  expect(sanitized).toContain("safeAfterQuotedHash: keep retries bounded");
});
