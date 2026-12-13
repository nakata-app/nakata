// Parse a slash command line. "/model gpt-4o" → {name:"model", args:["gpt-4o"]}.
// Returns null when the text is not a slash command.

export interface ParsedCommand {
	name: string;
	args: string[];
	raw: string;
}

// Command name: starts with a letter, then letters/digits/_/- (so "/terminal-setup"
// and "/release-notes" parse, but "/" or "/123" do not). Hyphen support is the
// reason a bare \w+ would be wrong.
const COMMAND_RE = /^\s*\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/;

/** Tokenise args respecting single/double quotes, so a quoted value with spaces
 *  stays one argument: `/model "gpt 4o"` → ["gpt 4o"]. */
function tokenizeArgs(s: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		out.push(m[1] ?? m[2] ?? m[3] ?? "");
	}
	return out;
}

export function parseSlashCommand(text: string): ParsedCommand | null {
	const match = COMMAND_RE.exec(text);
	if (!match) return null;
	const name = match[1]!;
	const rest = match[2]?.trim() ?? "";
	const args = rest.length > 0 ? tokenizeArgs(rest) : [];
	return { name, args, raw: text.trim() };
}
