import { expect, test } from "bun:test";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

test("credential labels drop indented same-indent JSON and diff continuations", () => {
  const input = [
    "token:",
    "  opaque-yaml-secret",
    "safePreference: keep review steps deterministic",
    "api_key: |",
    "  opaque-block-line-one",
    "  opaque-block-line-two",
    "nextPreference: keep commits focused",
    '"credential":',
    '  "opaque-json-secret"',
    "jsonSafe: preserve useful preference text",
    '"token":',
    '"opaque-json-same-indent",',
    '"safeAfterSameIndent": "keep verification explicit"',
    "token:",
    "https://private.example/opaque-token-value",
    "safeAfterUrl: keep error handling explicit",
    "secret:",
    "opaque:colon-bearing-secret",
    "safeAfterColon: keep tests deterministic",
    '"credentials":',
    "{",
    '  "username": "private-user",',
    '  "value": "opaque-nested-secret"',
    "},",
    '"safeAfterObject": "keep changes reviewable"',
    '"secret":',
    "[",
    '"opaque-array-secret-one",',
    '"opaque-array-secret-two"',
    "],",
    '"safeAfterArray": "keep diffs focused"',
    "+secret:",
    "+  opaque-diff-secret",
    "+export const safeDiffSignal = true",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-yaml-secret",
    "opaque-block-line-one",
    "opaque-block-line-two",
    "opaque-json-secret",
    "opaque-json-same-indent",
    "private.example/opaque-token-value",
    "opaque:colon-bearing-secret",
    "private-user",
    "opaque-nested-secret",
    "opaque-array-secret-one",
    "opaque-array-secret-two",
    "opaque-diff-secret",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safePreference: keep review steps deterministic");
  expect(sanitized).toContain("nextPreference: keep commits focused");
  expect(sanitized).toContain("jsonSafe: preserve useful preference text");
  expect(sanitized).toContain('"safeAfterSameIndent": "keep verification explicit"');
  expect(sanitized).toContain("safeAfterUrl: keep error handling explicit");
  expect(sanitized).toContain("safeAfterColon: keep tests deterministic");
  expect(sanitized).toContain('"safeAfterObject": "keep changes reviewable"');
  expect(sanitized).toContain('"safeAfterArray": "keep diffs focused"');
  expect(sanitized).toContain("+export const safeDiffSignal = true");
});

test("credential labels keep indentless YAML sequences private until the next mapping key", () => {
  const input = [
    "token:",
    "- opaque-sequence-secret-one",
    "- opaque-sequence-secret-two",
    "  - opaque-nested-sequence-secret",
    "safePreference: keep commits reviewable",
    "+credential:",
    "+- opaque-diff-sequence-secret-one",
    "+- opaque-diff-sequence-secret-two",
    "+safeDiffPreference: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-sequence-secret-one",
    "opaque-sequence-secret-two",
    "opaque-nested-sequence-secret",
    "opaque-diff-sequence-secret-one",
    "opaque-diff-sequence-secret-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safePreference: keep commits reviewable");
  expect(sanitized).toContain("+safeDiffPreference: keep verification explicit");
});

test("credential labels recognize YAML block scalar indentation indicators", () => {
  const input = [
    "api_key: |2-",
    "  opaque-indented-block-one",
    "  opaque-indented-block-two",
    "safeAfterIndentIndicator: keep retries bounded",
    "secret: >-2 # folded secret",
    "  opaque-folded-block-one",
    "  opaque-folded-block-two",
    "safeAfterFoldedIndicator: keep diffs focused",
    "+token: |+2",
    "+  opaque-diff-block-one",
    "+  opaque-diff-block-two",
    "+safeAfterDiffIndicator: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-indented-block-one",
    "opaque-indented-block-two",
    "opaque-folded-block-one",
    "opaque-folded-block-two",
    "opaque-diff-block-one",
    "opaque-diff-block-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterIndentIndicator: keep retries bounded");
  expect(sanitized).toContain("safeAfterFoldedIndicator: keep diffs focused");
  expect(sanitized).toContain("+safeAfterDiffIndicator: keep verification explicit");
});

test("credential labels keep YAML node-property and inline flow continuations private", () => {
  const input = [
    "credentials: &shared",
    "  username: private-user",
    "  value: opaque-anchor-secret",
    "safeAfterAnchor: keep reviews deterministic",
    "secret: !vault |2-",
    "  opaque-vault-secret-one",
    "  opaque-vault-secret-two",
    "safeAfterVault: keep commits focused",
    "token: !!str",
    "  opaque-tagged-secret",
    "safeAfterTag: keep retries bounded",
    "credential: !<tag:example.com,2026:vault> &named {",
    '  "value": "opaque-tagged-flow-secret"',
    "}",
    "safeAfterTaggedFlow: keep changes reviewable",
    "+secret: [",
    '+  "opaque-inline-array-secret-one",',
    '+  "opaque-inline-array-secret-two"',
    "+]",
    "+safeAfterInlineFlow: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "private-user",
    "opaque-anchor-secret",
    "opaque-vault-secret-one",
    "opaque-vault-secret-two",
    "opaque-tagged-secret",
    "opaque-tagged-flow-secret",
    "opaque-inline-array-secret-one",
    "opaque-inline-array-secret-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterAnchor: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterVault: keep commits focused");
  expect(sanitized).toContain("safeAfterTag: keep retries bounded");
  expect(sanitized).toContain("safeAfterTaggedFlow: keep changes reviewable");
  expect(sanitized).toContain("+safeAfterInlineFlow: keep verification explicit");
});

test("credential labels keep explicit YAML mapping values private", () => {
  const input = [
    "? token",
    ": opaque-explicit-secret",
    "safeAfterExplicit: keep reviews focused",
    '? "credentials"',
    ": &shared",
    "  username: private-explicit-user",
    "  value: opaque-explicit-anchor-secret",
    "safeAfterExplicitAnchor: keep commits small",
    "? secret",
    ": !vault |2-",
    "  opaque-explicit-block-one",
    "  opaque-explicit-block-two",
    "safeAfterExplicitBlock: keep retries bounded",
    "+? api_key",
    "+: [",
    '+  "opaque-explicit-diff-one",',
    '+  "opaque-explicit-diff-two"',
    "+]",
    "+safeAfterExplicitDiff: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-explicit-secret",
    "private-explicit-user",
    "opaque-explicit-anchor-secret",
    "opaque-explicit-block-one",
    "opaque-explicit-block-two",
    "opaque-explicit-diff-one",
    "opaque-explicit-diff-two",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterExplicit: keep reviews focused");
  expect(sanitized).toContain("safeAfterExplicitAnchor: keep commits small");
  expect(sanitized).toContain("safeAfterExplicitBlock: keep retries bounded");
  expect(sanitized).toContain("+safeAfterExplicitDiff: keep verification explicit");
});

test("credential labels keep triple-quoted and heredoc values private", () => {
  const input = [
    'token = """',
    "opaque-toml-secret-one",
    'escaped delimiter \\""" must not close the secret',
    "opaque-toml-secret-two",
    '"""',
    "safeAfterToml: keep reviews deterministic",
    "secret = '''",
    "opaque-literal-secret-one",
    "opaque-literal-secret-two",
    "'''",
    "safeAfterLiteral: keep commits focused",
    "password=<<'PRIVATE_END'",
    "opaque-heredoc-secret-one",
    "opaque-heredoc-secret-two",
    "PRIVATE_END",
    "safeAfterHeredoc: keep retries bounded",
    "+api_token=<<-DIFF_END",
    "+\topaque-diff-heredoc-secret",
    "+\tDIFF_END",
    "+safeAfterDiffHeredoc: keep verification explicit",
  ].join("\n");

  const sanitized = sanitizeAdaptiveLearnerText(input);
  for (const secret of [
    "opaque-toml-secret-one",
    "opaque-toml-secret-two",
    "opaque-literal-secret-one",
    "opaque-literal-secret-two",
    "opaque-heredoc-secret-one",
    "opaque-heredoc-secret-two",
    "opaque-diff-heredoc-secret",
  ]) expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain("safeAfterToml: keep reviews deterministic");
  expect(sanitized).toContain("safeAfterLiteral: keep commits focused");
  expect(sanitized).toContain("safeAfterHeredoc: keep retries bounded");
  expect(sanitized).toContain("+safeAfterDiffHeredoc: keep verification explicit");
});
