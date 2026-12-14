// Wire action picker: a standalone, arrow-key selectable menu shown when the
// user types `/wire` with no subcommand. It exists so the user never has to
// memorize `/wire send|listen|discover` syntax: pick an action, then type the
// small follow-up (target/message). Native ANSI prompt — no React/Ink.

import type { ParsedKey } from "../../termio/parse-keypress.ts";
import {
	ANSI,
	drawBox,
	type PromptStep,
	printableText,
	runNativePrompt,
	style,
} from "./native-prompt.ts";

export type WireAction =
	| "send"
	| "listen"
	| "discover"
	| "dialogue"
	| "agents";

const ACTIONS: {
	value: WireAction;
	label: string;
	description: string;
}[] = [
	{
		value: "send",
		label: "Send",
		description: "bir agent'a mesaj yolla (sonra: kime + mesaj sorulur)",
	},
	{
		value: "listen",
		label: "Listen",
		description: "toggle listening: incoming messages land in the next turn",
	},
	{
		value: "discover",
		label: "Discover",
		description: "show who is online on the relay and which agents exist",
	},
	{
		value: "dialogue",
		label: "Dialogue",
		description: "two agents discuss, you watch (the main session is not split)",
	},
	{
		value: "agents",
		label: "Agents",
		description: "list wired agents (for add/remove)",
	},
];

export interface WirePickerPromptState {
	cursorIndex: number;
}

export function stepWirePicker(
	state: WirePickerPromptState,
	key: ParsedKey,
): PromptStep<WirePickerPromptState, WireAction | null> {
	const count = ACTIONS.length;
	if ((key.ctrl && key.name === "c") || key.name === "escape") {
		return { kind: "done", result: null };
	}
	const input = printableText(key);
	if (key.name === "up" || input === "k") {
		return {
			kind: "continue",
			state: { cursorIndex: (state.cursorIndex - 1 + count) % count },
		};
	}
	if (key.name === "down" || input === "j") {
		return {
			kind: "continue",
			state: { cursorIndex: (state.cursorIndex + 1) % count },
		};
	}
	const digit = Number.parseInt(input, 10);
	if (!Number.isNaN(digit) && digit >= 1 && digit <= count) {
		return { kind: "done", result: ACTIONS[digit - 1]!.value };
	}
	if (key.name === "return" || key.name === "enter") {
		return { kind: "done", result: ACTIONS[state.cursorIndex]!.value };
	}
	return { kind: "continue", state };
}

export function renderWirePickerPrompt(
	state: WirePickerPromptState,
	columns = 80,
): string[] {
	const count = ACTIONS.length;
	const lines: string[] = [
		style("Wire · ne yapmak istersin?", ANSI.bold, ANSI.yellowBright),
		"",
	];
	for (let index = 0; index < ACTIONS.length; index++) {
		const choice = ACTIONS[index]!;
		const active = index === state.cursorIndex;
		const labelLine = `${active ? "❯ " : "  "}[${index + 1}] ${choice.label}`;
		lines.push(
			active
				? style(labelLine, ANSI.bold, ANSI.blueBright)
				: style(labelLine, ANSI.white),
		);
		lines.push(style(` ${choice.description}`, ANSI.blackBright));
		lines.push("");
	}
	lines.push(
		style(
			`↑/↓ or 1-${count} · Enter selects · Esc exits`,
			ANSI.blackBright,
		),
	);
	return drawBox(lines, {
		borderStyle: "single",
		borderColor: ANSI.yellowBright,
		paddingX: 1,
		paddingY: 1,
		maxWidth: columns,
	});
}

export async function showWirePicker(): Promise<WireAction | null> {
	return await runNativePrompt<WirePickerPromptState, WireAction | null>({
		initialState: { cursorIndex: 0 },
		render: renderWirePickerPrompt,
		onKey: stepWirePicker,
		onErrorResult: () => null,
	});
}
