import type { LocalCommand } from "../types.ts";
import { runSafe } from "./git-shared.ts";

const READONLY_SUBCMDS = new Set(["status", "log", "diff", "show", "branch", "remote", "blame"]);
const WRITE_SUBCMDS = new Set(["commit", "push", "reset", "checkout", "rebase", "merge"]);

/** Flags that would let an otherwise read-only subcommand write files or run
 *  configured diff/filter drivers. */
const WRITE_FLAG = /^(?:--output(?:=|$)|--ext-diff$)/;
/** `branch` mutates refs through these short/long options. */
const BRANCH_WRITE_SHORT = /^-[^-\s]*[dDmMcCfut]/;
const BRANCH_WRITE_LONG =
	/^--(?:delete|move|copy|force|edit-description|set-upstream-to|unset-upstream|track|no-track|create-reflog)(?:=|$)/;
/** `remote` mutates config through these sub-subcommands. */
const REMOTE_WRITE = new Set([
	"add",
	"rename",
	"remove",
	"rm",
	"set-head",
	"set-branches",
	"set-url",
	"prune",
	"update",
]);

function readOnlyViolation(sub: string, args: string[]): string | undefined {
	const rest = args.slice(1);
	for (const arg of rest) {
		if (WRITE_FLAG.test(arg)) return `option not allowed for read-only git: ${arg}`;
		if (sub === "branch" && (BRANCH_WRITE_SHORT.test(arg) || BRANCH_WRITE_LONG.test(arg)))
			return `mutating branch option not allowed: ${arg}`;
		if (sub === "remote" && REMOTE_WRITE.has(arg))
			return `mutating remote command not allowed: ${arg}`;
	}
	return undefined;
}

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
    const violation = readOnlyViolation(sub, input.args);
    if (violation) {
      return { content: `read-only git commands only (${violation}).`, isError: true };
    }
    const result = runSafe(["git", ...input.args], ctx.cwd);
    return { content: result.stdout || "(no output)", isError: result.exitCode !== 0 };
  },
};
