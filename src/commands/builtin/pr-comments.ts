import type { LocalCommand } from "../types.ts";
import { runSafe, ghGuard } from "./git-shared.ts";

export const prCommentsCommand: LocalCommand = {
  type: "local",
  name: "pr-comments",
  description: "/pr-comments [PR#] -- show GitHub PR comments.",
  async execute(input, ctx) {
    const err = ghGuard(ctx.cwd);
    if (err) return { content: err, isError: true };

    const argv = ["gh", "pr", "view"];
    if (input.args[0] && /^\d+$/.test(input.args[0])) {
      argv.push(input.args[0]);
    }
    argv.push("--json", "comments", "--jq", ".comments[] | \"[\" + .author.login + \"] \" + .body");

    const result = runSafe(argv, ctx.cwd);
    const content = result.stdout.trim() || "(no comments)";
    return { content, isError: result.exitCode !== 0 };
  },
};
