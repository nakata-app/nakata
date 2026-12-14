import type { LocalCommand } from "../types.ts";
import { runSafe, ghGuard, clip } from "./git-shared.ts";

const CLIP_LINES = 400;

export const reviewPrCommand: LocalCommand = {
  type: "local",
  name: "review-pr",
  description: "/review-pr [PR#] -- show the PR diff (forward it to the model for review).",
  async execute(input, ctx) {
    const err = ghGuard(ctx.cwd);
    if (err) return { content: err, isError: true };

    const argv = ["gh", "pr", "diff"];
    if (input.args[0] && /^\d+$/.test(input.args[0])) {
      argv.push(input.args[0]);
    }

    const result = runSafe(argv, ctx.cwd);
    const content = result.stdout.trim() || "(no diff)";
    return { content: clip(content, CLIP_LINES), isError: result.exitCode !== 0 };
  },
};
