// Import builtin skill text so Bun embeds it into the compiled single-file
// executable. Runtime filesystem scans cannot see repository SKILL.md files
// after installation.

import conventionalCommit from "./builtin/conventional-commit/SKILL.md" with {
	type: "text",
};
import deliveryWorkflow from "./builtin/delivery-workflow/SKILL.md" with {
	type: "text",
};
import modlens from "./builtin/modlens/SKILL.md" with {
	type: "text",
};

export const embeddedBuiltinSkills = [
	{ directory: "conventional-commit", text: conventionalCommit },
	{ directory: "delivery-workflow", text: deliveryWorkflow },
	{ directory: "modlens", text: modlens },
] as const;
