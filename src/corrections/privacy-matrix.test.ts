import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
describe("adaptive privacy matrix", () => {
 for (const statement of [
  "Authorization: Bearer secret-token",
  "password = hunter2",
  "api_key=sk-secret",
  "file:///Users/me/private.txt",
  "ssh://git.internal.local/team/repo",
  "s3://private-bucket/client-data",
  "gs://internal-bucket/object",
  "ftp://files.internal.local/private.txt",
  "user@example.com prefers this",
  "\u001b[2Jclear the screen before replies",
  String.raw`\\server\private-share\client.txt`,
  "~/.ssh/config",
  "$HOME/.config/private.json",
  "${HOME}/.config/private.json",
  String.raw`%USERPROFILE%\Documents\client.txt`,
  String.raw`src\private\config.json`,
 ]) {
  test(`blocks private evidence: ${JSON.stringify(statement.slice(0, 20))}`, () => { const compiler = new CorrectionCompiler({ home: mkdtempSync(join(tmpdir(), "taste-")) }); expect(() => compiler.observe({ sessionId: "s", source: "adaptive_inference", ontology: "preference", scope: "personal", topic: "workflow", statement, verified: false, outcome: "accepted" })).toThrow(); });
 }
});
