// Startup TUI surface + permission mode (+ optional taste axis) picker.
// Native ANSI prompt — no React/Ink.

import type { PermissionMode } from "../../permission/types.ts";
import type { ParsedKey } from "../../termio/parse-keypress.ts";
import {
	ANSI,
	drawBox,
	fgRgb,
	type PromptStep,
	printableText,
	runNativePrompt,
	style,
} from "./native-prompt.ts";
import {
	type StartupSelection,
	type StartupSurface,
	TUI_PERMISSION_MODE_ORDER,
} from "./startup-picker.ts";

const SURFACES: {
	value: StartupSurface;
	label: string;
	description: string;
}[] = [
	{
		value: "full",
		label: "Full TUI (recommended)",
		description:
			"Full capability: 115 tools, MCP, agents, workflows, and memory.",
	},
	{
		value: "lean",
		label: "Lean TUI",
		description:
			"Focused coding: 20 core tools, lower token use; MCP on demand.",
	},
];

const PERMISSION_DETAILS: Record<
	(typeof TUI_PERMISSION_MODE_ORDER)[number],
	{
		label: string;
		description: string;
	}
> = {
	autoMode: {
		label: "Auto",
		description: "workspace edits & local dev auto-approved; risky/external actions ask (recommended)",
	},
	plan: {
		label: "Plan",
		description: "read and plan without making changes",
	},
	bypassPermissions: {
		label: "Bypass",
		description: "approve all actions except explicit deny rules",
	},
};

const PERMISSIONS: {
	value: PermissionMode;
	label: string;
	description: string;
}[] = TUI_PERMISSION_MODE_ORDER.map((value) => ({
	value,
	...PERMISSION_DETAILS[value],
}));

// Optional third axis: whether to learn coding taste from prior sessions on
// start. Only shown when new unscanned sessions have accumulated.
const TASTE: { value: boolean; label: string; description: string }[] = [
	{
		value: true,
		label: "Yes, learn",
		description: "scan prior sessions for lasting preferences",
	},
	{
		value: false,
		label: "Not now",
		description: "skip; run /taste learn anytime",
	},
];

// Calm monochrome palette matching the minimal setup screen.
const FRAME = fgRgb(196, 202, 194);
const TITLE = fgRgb(174, 180, 172);
const ACCENT = fgRgb(255, 255, 255);
const NEUTRAL = fgRgb(218, 222, 216);
const MUTED = fgRgb(154, 160, 154);

export interface StartupPickerState {
	surfaceIndex: number;
	permissionIndex: number;
	tasteIndex: number;
	cursorIndex: number;
	showTasteAxis: boolean;
}

export function createStartupPickerState(
	showTasteAxis = false,
): StartupPickerState {
	return {
		surfaceIndex: 0,
		permissionIndex: 0,
		tasteIndex: 0,
		cursorIndex: 0,
		showTasteAxis,
	};
}

function buildSelection(
	surfaceIndex: number,
	permissionIndex: number,
	tasteIndex: number,
	showTasteAxis: boolean,
): StartupSelection {
	return {
		surface: SURFACES[surfaceIndex]!.value,
		permissionMode: PERMISSIONS[permissionIndex]!.value,
		...(showTasteAxis ? { learnFromHistory: TASTE[tasteIndex]!.value } : {}),
	};
}

export function stepStartupPicker(
	state: StartupPickerState,
	key: ParsedKey,
): PromptStep<StartupPickerState, StartupSelection | null> {
	const tasteCount = state.showTasteAxis ? TASTE.length : 0;
	const choiceCount = SURFACES.length + PERMISSIONS.length + tasteCount;
	const permissionStart = SURFACES.length;
	const tasteStart = SURFACES.length + PERMISSIONS.length;
	const inSurfaceSection = state.cursorIndex < permissionStart;
	const inPermissionSection =
		state.cursorIndex >= permissionStart && state.cursorIndex < tasteStart;

	if ((key.ctrl && key.name === "c") || key.name === "escape") {
		return { kind: "done", result: null };
	}
	const input = printableText(key);
	if (key.name === "up" || input === "k") {
		return {
			kind: "continue",
			state: {
				...state,
				cursorIndex: (state.cursorIndex - 1 + choiceCount) % choiceCount,
			},
		};
	}
	if (key.name === "down" || input === "j") {
		return {
			kind: "continue",
			state: {
				...state,
				cursorIndex: (state.cursorIndex + 1) % choiceCount,
			},
		};
	}

	const digit = Number.parseInt(input, 10);
	if (!Number.isNaN(digit) && digit >= 1) {
		const index = digit - 1;
		if (inSurfaceSection) {
			if (index < SURFACES.length) {
				return {
					kind: "continue",
					state: {
						...state,
						surfaceIndex: index,
						cursorIndex: permissionStart + state.permissionIndex,
					},
				};
			}
			return { kind: "continue", state };
		}
		if (inPermissionSection) {
			if (index < PERMISSIONS.length) {
				if (state.showTasteAxis) {
					return {
						kind: "continue",
						state: {
							...state,
							permissionIndex: index,
							cursorIndex: tasteStart + state.tasteIndex,
						},
					};
				}
				return {
					kind: "done",
					result: buildSelection(
						state.surfaceIndex,
						index,
						state.tasteIndex,
						false,
					),
				};
			}
			return { kind: "continue", state };
		}
		if (index < TASTE.length) {
			return {
				kind: "done",
				result: buildSelection(
					state.surfaceIndex,
					state.permissionIndex,
					index,
					true,
				),
			};
		}
		return { kind: "continue", state };
	}

	if (key.name !== "return" && key.name !== "enter") {
		return { kind: "continue", state };
	}

	if (inSurfaceSection) {
		return {
			kind: "continue",
			state: {
				...state,
				surfaceIndex: state.cursorIndex,
				cursorIndex: permissionStart + state.permissionIndex,
			},
		};
	}
	if (inPermissionSection) {
		const nextPermissionIndex = state.cursorIndex - permissionStart;
		if (state.showTasteAxis) {
			return {
				kind: "continue",
				state: {
					...state,
					permissionIndex: nextPermissionIndex,
					cursorIndex: tasteStart + state.tasteIndex,
				},
			};
		}
		return {
			kind: "done",
			result: buildSelection(
				state.surfaceIndex,
				nextPermissionIndex,
				state.tasteIndex,
				false,
			),
		};
	}
	const nextTasteIndex = state.cursorIndex - tasteStart;
	return {
		kind: "done",
		result: buildSelection(
			state.surfaceIndex,
			state.permissionIndex,
			nextTasteIndex,
			true,
		),
	};
}

export function renderStartupPicker(
	state: StartupPickerState,
	columns = 100,
): string[] {
	const tasteStart = SURFACES.length + PERMISSIONS.length;
	const lines: string[] = [
		style("Nakata · Startup", ANSI.bold, TITLE),
		"",
		style("TUI surface", MUTED),
		"",
	];

	for (let index = 0; index < SURFACES.length; index++) {
		const choice = SURFACES[index]!;
		const active = index === state.cursorIndex;
		const marker = active ? "❯ " : index === state.surfaceIndex ? "✓ " : "  ";
		const head = `${marker}[${index + 1}] ${choice.label.padEnd(23)}`;
		const left = active
			? style(head, ANSI.bold, ACCENT)
			: style(head, NEUTRAL);
		lines.push(`${left}${style(` · ${choice.description}`, MUTED)}`);
	}

	lines.push("", style("Permission mode", MUTED), "");
	for (let index = 0; index < PERMISSIONS.length; index++) {
		const choice = PERMISSIONS[index]!;
		const absoluteIndex = SURFACES.length + index;
		const active = absoluteIndex === state.cursorIndex;
		const marker = active ? "❯ " : index === state.permissionIndex ? "✓ " : "  ";
		const head = `${marker}[${index + 1}] ${choice.label.padEnd(14)}`;
		const left = active
			? style(head, ANSI.bold, ACCENT)
			: style(head, NEUTRAL);
		lines.push(`${left}${style(` · ${choice.description}`, MUTED)}`);
	}

	if (state.showTasteAxis) {
		lines.push("", style("Learn coding taste from prior sessions?", MUTED), "");
		for (let index = 0; index < TASTE.length; index++) {
			const choice = TASTE[index]!;
			const absoluteIndex = tasteStart + index;
			const active = absoluteIndex === state.cursorIndex;
			const marker = active ? "❯ " : index === state.tasteIndex ? "✓ " : "  ";
			const head = `${marker}[${index + 1}] ${choice.label.padEnd(14)}`;
			const left = active
				? style(head, ANSI.bold, ACCENT)
				: style(head, NEUTRAL);
			lines.push(`${left}${style(` · ${choice.description}`, MUTED)}`);
		}
	}

	lines.push(
		"",
		style("↑/↓ or number keys · Enter confirms · Esc exits", MUTED),
	);

	return drawBox(lines, {
		borderStyle: "round",
		borderColor: FRAME,
		paddingX: 2,
		paddingY: 1,
		maxWidth: columns,
	});
}

export async function showStartupPicker(
	showTasteAxis = false,
): Promise<StartupSelection | null> {
	return await runNativePrompt<StartupPickerState, StartupSelection | null>({
		initialState: createStartupPickerState(showTasteAxis),
		render: renderStartupPicker,
		onKey: stepStartupPicker,
		onErrorResult: () => null,
	});
}
