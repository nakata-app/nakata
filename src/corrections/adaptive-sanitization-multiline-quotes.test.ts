import { expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("multiline YAML quoted credential scalars remain private until their closing quote", () => {
  const input = [
    'token: "opaque-double-secret-one',
    'opaque-double-secret-two"',
    "safeAfterDouble: keep reviews deterministic",
    "secret: 'opaque-single-secret-one",
    "opaque ''quoted'' single secret two'",
    "safeAfterSingle: keep commits focused",
    '+password: "opaque-diff-quoted-secret-one',
    '+opaque-diff-quoted-secret-two"',
    "+safeAfterDiffQuote: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-double-secret-one",
    "opaque-double-secret-two",
    "opaque-single-secret-one",
    "opaque ''quoted'' single secret two",
    "opaque-diff-quoted-secret-one",
    "opaque-diff-quoted-secret-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterDouble: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterSingle: keep commits focused");
  expect(sanitized).toContain("+safeAfterDiffQuote: keep verification explicit");
});

test("brackets inside continued YAML flow quotes cannot close secret containers early", () => {
  const input = [
    "credentials: [",
    '  "opaque-flow-secret-one',
    '  ] } # still inside the quoted scalar",',
    '  "opaque-flow-secret-two"',
    "]",
    "safeAfterFlowQuote: keep retries bounded",
    "secret: {",
    "  value: 'opaque-object-secret-one",
    "  } ] # still quoted',",
    "  next: 'opaque-object-secret-two'",
    "}",
    "safeAfterObjectQuote: keep changes reviewable",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-flow-secret-one",
    "still inside the quoted scalar",
    "opaque-flow-secret-two",
    "opaque-object-secret-one",
    "still quoted",
    "opaque-object-secret-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterFlowQuote: keep retries bounded");
  expect(sanitized).toContain("safeAfterObjectQuote: keep changes reviewable");
});
