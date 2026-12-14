import type { TurnState } from "../interactive-core/turn-state.ts";

export function restoreCompletedCompactRow(
	turnState: Pick<TurnState, "apply">,
	options: { id: string; startedAt: number; content: string },
): void {
	turnState.apply({
		type: "tool_start",
		id: options.id,
		name: "Compact",
		preview: "Compressing…",
		createdAt: options.startedAt,
	});
	turnState.apply({
		type: "tool_finish",
		id: options.id,
		content: options.content,
		isError: false,
	});
}
