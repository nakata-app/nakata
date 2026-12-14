import type { LocalCommand } from "../types.ts";
import { runSafe } from "./git-shared.ts";

export const logCommand: LocalCommand = {
  type: "local",
  name: "log",
  description: "git log --oneline (default 15 commits, change with /log N).",
  async execute(input, ctx) {
    let n = 15;
    if (input.args[0]) {
      const parsed = Number.parseInt(input.args[0], 10);
      if (!Number.isNaN(parsed) && parsed > 0) n = parsed;
    }
    const result = runSafe(["git", "log", "--oneline", `-${n}`], ctx.cwd);
    return { content: result.stdout.trim() || "(no commits)", isError: result.exitCode !== 0 };
  },
};
