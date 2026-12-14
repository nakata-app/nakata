import type { PromptCommand } from "../types.ts";
import { buildSecurityReviewPrompt } from "../../director/security-review.ts";

// /security-review [scope] -- adversarial security audit of pending changes.
//
// Expands into a brief that tells the
// Director to:
//   1. Capture the branch diff (git diff, or a verifier Zeus worker).
//   2. Audit every changed hunk against a fixed vulnerability taxonomy, fanning
//      scout / reviewer Zeus workers out in parallel to read the touched code.
//   3. Report findings with severity, file:line, and remediation, or an honest
//      CLEAN verdict.
//
// With no argument it reviews the whole branch diff; an argument narrows the
// scope. Prompt-type command: pure brief, no extra infra, hermetically testable.

export const securityReviewCommand: PromptCommand = {
	type: "prompt",
	name: "security-review",
	description:
		"Adversarial security audit of the pending changes: captures the branch diff, walks it against a vulnerability taxonomy (injection, auth, secrets, path traversal, SSRF, crypto, and more), and reports findings with severity and remediation.",
	async execute(input) {
		return { prompt: buildSecurityReviewPrompt(input.args.join(" ")) };
	},
};
