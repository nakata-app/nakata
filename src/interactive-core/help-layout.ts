export interface HelpRow {
	name: string;
	ui: "direct" | "picker" | "panel";
	description: string;
}

function wrapWords(text: string, width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.trim().split(/\s+/)) {
		if (!line) {
			line = word;
			continue;
		}
		if (line.length + 1 + word.length <= width) {
			line += ` ${word}`;
			continue;
		}
		lines.push(line);
		line = word;
	}
	if (line) lines.push(line);
	return lines;
}

export function formatHelpRow(
	command: HelpRow,
	view: { width: number; selected: boolean },
): string[] {
	const marker = view.selected ? "❯ " : "  ";
	if (view.width < 48) {
		const indent = "    ";
		return [
			`${marker}/${command.name}  ${command.ui}`,
			...wrapWords(command.description, Math.max(1, view.width - indent.length)).map(
				line => `${indent}${line}`,
			),
		];
	}

	const name = `${marker}/${command.name}`.padEnd(24);
	return [`${name}${command.ui.padEnd(8)}${command.description}`];
}
