import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext } from "../src/commands/types.ts";

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; console.error(`  ok   ${name}`); }
  else { fail++; console.error(`  FAIL ${name}`); }
}

const reg = buildCommandRegistry();

function ctx(cwd: string): CommandContext {
  return {
    cwd,
    sessionId: "smoke",
    sessionPath: "/tmp/smoke.jsonl",
    model: "deepseek-v4-pro",
    settings: {},
    toolNames: [],
    commands: reg.infos(),
  };
}

async function main(): Promise<void> {
  const noRepo = mkdtempSync(join(tmpdir(), "svelka-git-norepo-"));
  const repo = mkdtempSync(join(tmpdir(), "svelka-git-repo-"));

  try {
    // init real git repo
    const { runSafe } = await import("../src/commands/builtin/git-shared.ts");
    runSafe(["git", "init"], repo);
    runSafe(["git", "config", "user.email", "test@test.com"], repo);
    runSafe(["git", "config", "user.name", "Test"], repo);

    console.error("[a] no-repo edge cases");
    {
      const r = await dispatchCommand(reg, "git", ["status"], "/git status", ctx(noRepo));
      check("(a) no repo -> isError, no crash", r.kind === "local" && r.isError === true);
    }

    console.error("[b] /git write subcmd rejection");
    {
      const r = await dispatchCommand(reg, "git", ["commit"], "/git commit", ctx(repo));
      check("(b) /git commit -> isError (read-only)", r.kind === "local" && r.isError === true && r.content.includes("read-only"));
    }
    {
      const r = await dispatchCommand(reg, "git", ["push"], "/git push", ctx(repo));
      check("(b2) /git push -> isError", r.kind === "local" && r.isError === true);
    }

    console.error("[c] /git no args");
    {
      const r = await dispatchCommand(reg, "git", [], "/git", ctx(repo));
      check("(c) /git no args -> isError", r.kind === "local" && r.isError === true);
    }

    console.error("[d] /commit empty message");
    {
      const r = await dispatchCommand(reg, "commit", [], "/commit", ctx(repo));
      check("(d) /commit empty message -> isError", r.kind === "local" && r.isError === true);
    }
    {
      const r = await dispatchCommand(reg, "commit", ["  "], "/commit   ", ctx(repo));
      check("(d2) /commit whitespace only -> isError", r.kind === "local" && r.isError === true);
    }

    console.error("[e] real repo /git status");
    {
      const r = await dispatchCommand(reg, "git", ["status"], "/git status", ctx(repo));
      check("(e) /git status -> ok, not isError", r.kind === "local" && !r.isError);
    }

    console.error("[f] /commit real commit");
    {
      writeFileSync(join(repo, "test.txt"), "hello");
      const r = await dispatchCommand(reg, "commit", ["test commit"], "/commit test commit", ctx(repo));
      check("(f) /commit -> no error, content non-empty", r.kind === "local" && !r.isError && r.content.length > 0);
    }

    console.error("[g] /diff --staged on clean repo");
    {
      const r = await dispatchCommand(reg, "diff", ["--staged"], "/diff --staged", ctx(repo));
      check("(g) /diff --staged -> no crash", r.kind === "local");
    }

    console.error("[h] /log N");
    {
      // write a few more commits
      writeFileSync(join(repo, "a.txt"), "a");
      runSafe(["git", "add", "a.txt"], repo);
      runSafe(["git", "commit", "-m", "second"], repo);
      const r = await dispatchCommand(reg, "log", ["2"], "/log 2", ctx(repo));
      check("(h) /log 2 -> max 2 lines (+ empty last)", r.kind === "local" && !r.isError && r.content.split("\n").filter(Boolean).length <= 2);
    }

    console.error("[i] gh absent fallback /pr-comments");
    {
      const { runSafe } = await import("../src/commands/builtin/git-shared.ts");
      const ghVer = runSafe(["gh", "--version"], repo);
      if (ghVer.exitCode !== 0) {
        const r = await dispatchCommand(reg, "pr-comments", [], "/pr-comments", ctx(repo));
        check("(i) gh absent -> /pr-comments isError + gh message", r.kind === "local" && r.isError === true && r.content.toLowerCase().includes("gh"));
      } else {
        pass++;
        console.error("  ok   (i) gh present, fallback test skipped");
      }
    }

    console.error("[j] gh absent fallback /review-pr");
    {
      const { runSafe } = await import("../src/commands/builtin/git-shared.ts");
      const ghVer = runSafe(["gh", "--version"], repo);
      if (ghVer.exitCode !== 0) {
        const r = await dispatchCommand(reg, "review-pr", [], "/review-pr", ctx(repo));
        check("(j) gh absent -> /review-pr isError + gh message", r.kind === "local" && r.isError === true && r.content.toLowerCase().includes("gh"));
      } else {
        pass++;
        console.error("  ok   (j) gh present, fallback test skipped");
      }
    }

    console.error("[k] /log default N=15 (no arg)");
    {
      const r = await dispatchCommand(reg, "log", [], "/log", ctx(repo));
      check("(k) /log no arg -> ok", r.kind === "local" && !r.isError);
    }

  } finally {
    rmSync(noRepo, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }

  console.error(`\n[smoke-git-commands] ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`[smoke-git-commands] FATAL ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
