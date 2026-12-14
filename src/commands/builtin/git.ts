import type { LocalCommand } from "../types.ts";
import { runSafe } from "./git-shared.ts";

const READONLY_SUBCMDS = new Set(["status", "log", "diff", "show", "branch", "remote", "blame"]);
const WRITE_SUBCMDS = new Set(["commit", "push", "reset", "checkout", "rebase", "merge"]);

export const gitCommand: LocalCommand = {
  type: "local",
  name: "git",
  description: "Raw git command (read-only: status, log, diff, show, branch, remote, blame).",
  async execute(input, ctx) {
    const sub = input.args[0];
    if (!sub) {
      return { content: "specify a subcommand: /git <status|log|diff|show|branch|remote|blame>", isError: true };
    }
    if (WRITE_SUBCMDS.has(sub)) {
      return { content: `read-only git commands only (${sub} not allowed). Use /commit to write.`, isError: true };
    }
    if (!READONLY_SUBCMDS.has(sub)) {
      return { content: `unknown subcommand: ${sub}. Allowed: ${[...READONLY_SUBCMDS].join(", ")}`, isError: true };
    }
    const result = runSafe(["git", ...input.args], ctx.cwd);
    return { content: result.stdout || "(no output)", isError: result.exitCode !== 0 };
  },
};
