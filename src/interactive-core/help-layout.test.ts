import { expect, test } from "bun:test";
import { formatHelpRow } from "./help-layout.ts";

const command = {
	name: "clear",
	ui: "direct" as const,
	description: "Clear the conversation context.",
};

test("wide help rows keep the interaction label separate from description", () => {
	const lines = formatHelpRow(command, { width: 80, selected: true });

	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("/clear");
	expect(lines[0]).toContain("direct  Clear the conversation context.");
	expect(lines[0]).not.toContain("directClear");
});

test("narrow help rows move the description to an indented line", () => {
	const lines = formatHelpRow(command, { width: 30, selected: false });

	expect(lines).toEqual([
		"  /clear  direct",
		"    Clear the conversation",
		"    context.",
	]);
});
