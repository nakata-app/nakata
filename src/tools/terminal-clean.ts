// Terminal output cleaner.
//
// Strips ANSI escape sequences, resolves in-place carriage-return (\r) progress
// bar/spinner overwrites, and collapses excessive blank lines. This drastically
// cuts prompt token bloat on build tools, package managers, and test runners
// (e.g. npm, bun, vite, curl, git) where terminal spinners produce thousands
// of raw bytes that visually represent only a single line.

const ANSI_REGEX = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\].*?(?:\x07|\x1b\\))/g;

/**
 * Clean raw stdout/stderr from subprocesses before LLM ingestion.
 */
export function cleanTerminalOutput(raw: string): string {
	if (!raw) return "";

	// 1. Strip ANSI escape sequences (colors, cursor moves, OSC titles, clear lines)
	let text = raw.replace(ANSI_REGEX, "");

	// 2. Resolve carriage return (\r) overwrites per line
	if (text.includes("\r")) {
		const lines = text.split("\n");
		const resolvedLines: string[] = [];
		for (const line of lines) {
			if (!line.includes("\r")) {
				resolvedLines.push(line);
				continue;
			}
			const segments = line.split("\r").filter((s) => s.length > 0);
			resolvedLines.push(segments.length > 0 ? segments[segments.length - 1]! : "");
		}
		text = resolvedLines.join("\n");
	}

	// 3. Collapse 3+ consecutive newlines into 2
	text = text.replace(/\n{3,}/g, "\n\n");

	return text;
}
