import type { LocalCommand } from "../types.ts";
import {
	DEFAULT_OUTPUT_STYLE_NAME,
	getOutputStyleByName,
	loadOutputStyleName,
	outputStyleNames,
	saveOutputStyleName,
} from "../../constants/outputStyles.ts";

function list(): string {
	return outputStyleNames()
		.map((n) => {
			const cfg = getOutputStyleByName(n);
			const desc = cfg ? cfg.description : "Default coding behaviour (no extra persona)";
			const mark = n === loadOutputStyleName() ? " (current)" : "";
			return `  ${n}${mark} - ${desc}`;
		})
		.join("\n");
}

export const outputStyleCommand: LocalCommand = {
	type: "local",
	name: "output-style",
	description: "Show or set the output style (default / Explanatory / Learning).",
	async execute(input) {
		const name = input.args[0];
		if (!name) {
			return {
				content:
					"Output styles:\n" +
					`${list()}\n` +
					"Set with /output-style <name> (applies on next start).",
			};
		}
		if (saveOutputStyleName(name)) {
			const note =
				name === DEFAULT_OUTPUT_STYLE_NAME
					? "Output style reset to default."
					: `Output style set to ${name}.`;
			return { content: `${note} Applies on next start.` };
		}
		return {
			content: `Unknown output style "${name}". Available: ${outputStyleNames().join(", ")}.`,
			isError: true,
		};
	},
};
