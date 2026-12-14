import { expect, test } from "bun:test";
import { getTheme } from "./shared/theme.ts";
import { renderInput, renderStatusBar } from "./view.ts";

const theme = getTheme("graphite");
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

test("composer placeholder shows the selected ChatGPT peer target", () => {
	const local = strip(renderInput("", 0, 80, theme).join("\n"));
	const peer = strip(
		renderInput("", 0, 80, theme, [], "default", null, 0, false, "ChatGPT Peer A").join(
			"\n",
		),
	);
	expect(local).toContain("Ask Nakata…");
	expect(peer).toContain("Ask ChatGPT Peer A…");
	expect(peer).not.toContain("Ask Nakata…");
	const status = strip(
		renderStatusBar(
			{ modelName: "test-model", composerTarget: "ChatGPT Peer A" },
			100,
			theme,
		).join("\n"),
	);
	expect(status).toContain("→ Peer A");
});
