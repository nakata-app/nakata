/**
 * Composer autocomplete decision core: slash-command and @-file mention
 * menu state. Pure and testable; entry.ts feeds the input line and gets
 * back the menu visibility, matches and completed token.
 */

export interface AutocompleteContext {
	line: string;
	cursor: number;
	commandNames: string[];
	listDir: (dirPart: string) => string[];
}

export interface AutocompleteResult {
	slashTyped: string | undefined;
	slashMatches: string[];
	mentionDir: string;
	mentionPrefix: string;
	fileMatches: string[];
	slashMenuOpen: boolean;
	fileMenuOpen: boolean;
	menuOpen: boolean;
	menuMatches: string[];
}

export function computeAutocomplete(ctx: AutocompleteContext): AutocompleteResult {
	const { line, cursor, commandNames, listDir } = ctx;
	const slashTyped = /^\/(\S*)$/.exec(line)?.[1];
	const slashMatches =
		slashTyped !== undefined ? commandNames.filter((n) => n.startsWith(slashTyped)) : [];
	const mentionTyped = /(?:^|\s)@([A-Za-z0-9._~\-/]*)$/.exec(
		line.slice(0, cursor),
	)?.[1];
	let mentionDir = "";
	let mentionPrefix = "";
	let fileMatches: string[] = [];
	if (mentionTyped !== undefined) {
		const si = mentionTyped.lastIndexOf("/");
		mentionDir = si === -1 ? "" : mentionTyped.slice(0, si);
		mentionPrefix = si === -1 ? mentionTyped : mentionTyped.slice(si + 1);
		fileMatches = listDir(mentionDir)
			.filter((e) => e.startsWith(mentionPrefix))
			.slice(0, 8);
	}
	const slashMenuOpen =
		slashMatches.length > 0 && !(slashMatches.length === 1 && slashMatches[0] === slashTyped);
	const fileMenuOpen =
		fileMatches.length > 0 &&
		!(fileMatches.length === 1 && fileMatches[0] === mentionPrefix);
	return {
		slashTyped,
		slashMatches,
		mentionDir,
		mentionPrefix,
		fileMatches,
		slashMenuOpen,
		fileMenuOpen,
		menuOpen: slashMenuOpen || fileMenuOpen,
		menuMatches: slashMenuOpen ? slashMatches : fileMatches,
	};
}
