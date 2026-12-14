import { describe, expect, test } from "bun:test";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

describe("adaptive learner sanitization", () => {
  test("drops generic credential assignments while preserving useful preference text", () => {
    const input = [
      "password = short-custom-value",
      "api_key: internal-key-without-provider-prefix",
      "api_token: another-short-token",
      "token = tiny-custom-token",
      "secret=opaque-private-value",
      "credential is local-only-value",
      "DATABASE_URL=postgres://private.example/db",
      "Keep future patches small and verify changes before completion.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    expect(sanitized).not.toContain("short-custom-value");
    expect(sanitized).not.toContain("internal-key-without-provider-prefix");
    expect(sanitized).not.toContain("another-short-token");
    expect(sanitized).not.toContain("tiny-custom-token");
    expect(sanitized).not.toContain("opaque-private-value");
    expect(sanitized).not.toContain("local-only-value");
    expect(sanitized).not.toContain("private.example");
    expect(sanitized).toContain("Keep future patches small");
  });

  test("drops natural-language quoted and localized credential labels", () => {
    const input = [
      "my password is hunter2",
      '"api_key": "tiny-custom-key"',
      "passphrase was correct-horse-battery-staple",
      "şifre: çok-gizli-değer",
      "parola şudur: başka-gizli-değer",
      "Prefer deterministic verification and small commits.",
    ].join("\n");

    const sanitized = sanitizeAdaptiveLearnerText(input);
    for (const secret of ["hunter2", "tiny-custom-key", "correct-horse-battery-staple", "çok-gizli-değer", "başka-gizli-değer"]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("Prefer deterministic verification and small commits.");
  });

  test("redacts shaped and multiline secrets before assignment filtering", () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const shaped = `sk-${"x".repeat(28)}`;
    const sanitized = sanitizeAdaptiveLearnerText(`Use ${shaped}\n${pem}\nPrefer deterministic verification.`);

    expect(sanitized).not.toContain(shaped);
    expect(sanitized).not.toContain("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=");
    expect(sanitized).toContain("[redacted: secret]");
    expect(sanitized).toContain("Prefer deterministic verification.");
  });

  test("detects secret-bearing metadata without flagging ordinary taste text", () => {
    expect(adaptiveTextContainsSecret("authorization: custom-short-token")).toBe(true);
    expect(adaptiveTextContainsSecret("password is custom-short-token")).toBe(true);
    expect(adaptiveTextContainsSecret('"connection_string": "local-secret"')).toBe(true);
    expect(adaptiveTextContainsSecret("token=short-custom-token")).toBe(true);
    expect(adaptiveTextContainsSecret("secret: low-entropy-value")).toBe(true);
    expect(adaptiveTextContainsSecret("credential is local-only-value")).toBe(true);
    expect(adaptiveTextContainsSecret("Prefer reviewable commits and concise status updates.")).toBe(false);
  });
});
