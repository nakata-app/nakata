import type { LocalCommand } from "../types.ts";
import { runSafe } from "./git-shared.ts";

export const commitCommand: LocalCommand = {
  type: "local",
  name: "commit",
  description: "/commit <message> -- git add -A + git commit -m <message>.",
  async execute(input, ctx) {
    const msg = input.args.join(" ").trim();
    if (!msg) {
      return { content: "commit message cannot be empty: /commit <message>", isError: true };
    }
    const addResult = runSafe(["git", "add", "-A"], ctx.cwd);
    if (addResult.exitCode !== 0) {
      return { content: `git add failed:\n${addResult.stdout}`, isError: true };
    }
    const commitResult = runSafe(["git", "commit", "-m", msg], ctx.cwd);
    return { content: commitResult.stdout.trim() || "(no output)", isError: commitResult.exitCode !== 0 };
  },
};
