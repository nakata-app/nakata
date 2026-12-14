import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions } from "./store.ts";

const HELPER = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importExternalSession } from ${JSON.stringify(new URL("./external-import.ts", import.meta.url).pathname)};
const [cwd, runtimeHome, externalHome, readyDir, startPath] = process.argv.slice(2);
process.env.SVELKA_RUNTIME_HOME = runtimeHome;
// nakataEnv() prefers NAKATA_RUNTIME_HOME; without this the operator shell's
// ambient value leaks into the helper child and routes imports elsewhere.
process.env.NAKATA_RUNTIME_HOME = runtimeHome;
writeFileSync(join(readyDir, String(process.pid)), "ready");
while (!existsSync(startPath)) Bun.sleepSync(1);
try {
  importExternalSession("codex", cwd, "rollout-race", externalHome);
  console.log("imported");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/already imported/.test(message)) console.log("duplicate");
  else { console.error(message); process.exit(2); }
}
`;

let root: string;
let runtimeHome: string;
let externalHome: string;
let cwd: string;
let previousRuntimeHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "external-import-concurrency-"));
  runtimeHome = join(root, "runtime-home");
  externalHome = join(root, "external-home");
  cwd = join(root, "cwd");
  mkdirSync(runtimeHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const source = join(externalHome, ".codex", "sessions");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "rollout-race.jsonl"), JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: "keep imports deterministic" },
  }));
  previousRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
  process.env.SVELKA_RUNTIME_HOME = runtimeHome;
process.env.NAKATA_RUNTIME_HOME = runtimeHome;
});

afterEach(() => {
  if (previousRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
  else process.env.SVELKA_RUNTIME_HOME = previousRuntimeHome;
  rmSync(root, { recursive: true, force: true });
});

describe("external import cross-process serialization", () => {
  test("concurrent imports of one foreign transcript create exactly one local session", async () => {
    const helperPath = join(root, "import-one.ts");
    const readyDir = join(root, "ready");
    const startPath = join(root, "start");
    mkdirSync(readyDir);
    writeFileSync(helperPath, HELPER);

    const concurrency = 6;
    const procs = Array.from({ length: concurrency }, () => Bun.spawn({
      cmd: ["bun", helperPath, cwd, runtimeHome, externalHome, readyDir, startPath],
      stdout: "pipe",
      stderr: "pipe",
    }));

    const deadline = Date.now() + 5_000;
    while (readdirSync(readyDir).length < concurrency && Date.now() < deadline) await Bun.sleep(5);
    expect(readdirSync(readyDir)).toHaveLength(concurrency);
    writeFileSync(startPath, "go");

    const results = await Promise.all(procs.map(async (proc) => {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout: stdout.trim(), stderr, exitCode };
    }));

    for (const result of results) expect(result.exitCode).toBe(0);
    expect(results.filter((result) => result.stdout === "imported")).toHaveLength(1);
    expect(results.filter((result) => result.stdout === "duplicate")).toHaveLength(concurrency - 1);
    expect(listSessions(cwd, runtimeHome, { includeArchived: true, includeFirstUserLine: false })).toHaveLength(1);
    expect(existsSync(startPath)).toBe(true);
  }, 30_000);
});
