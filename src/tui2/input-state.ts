/** Composer input state for the immediate-mode TUI. */
export interface InputState {
	text: string;
	cursor: number;
	history: string[];
	historyIndex: number;
}
