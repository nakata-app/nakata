export const SUMMARIZE_AT_WINDOW_FRACTION = 0.85;

const learnedContextWindows = new Map<string, number>();

export function parseContextLimit(error: string | undefined): number | undefined {
	const text = error ?? "";
	const match =
		/maximum context length is (\d[\d,]*)/i.exec(text) ??
		/tokens? > (\d[\d,]*) maximum/i.exec(text);
	if (!match) return undefined;
	const limit = Number(match[1].replaceAll(",", ""));
	return Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

export function rememberContextWindow(model: string, tokens: number): void {
	learnedContextWindows.set(model, tokens);
}

export function learnedContextWindow(model: string): number | undefined {
	return learnedContextWindows.get(model);
}
