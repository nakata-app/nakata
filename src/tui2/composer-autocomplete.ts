import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve as pathResolve } from "node:path";
import { createAutocompleteCache } from "./autocomplete-cache.ts";
import { isSlashCommandMenuOpen } from "./keymap.ts";

export interface ComposerAutocompleteDeps {
	getCwd: () => string;
	commandNames: string[];
	getInput: () => { text: string; cursor: number };
}

export interface ComposerAutocomplete {
	/** List a cwd-relative dir (same semantics as the React TUI's listDirNames). */
	listDir: (dirPart: string) => string[];
	cache: ReturnType<typeof createAutocompleteCache>;
	isMenuOpen: () => boolean;
}

/** Composer @-mention / slash autocomplete surface extracted from entry.ts. */
export function createComposerAutocomplete(deps: ComposerAutocompleteDeps): ComposerAutocomplete {
	const listDir = (dirPart: string): string[] => {
		try {
			const base = dirPart.startsWith("~/")
				? pathResolve(homedir(), dirPart.slice(2))
				: pathResolve(deps.getCwd(), dirPart);
			return readdirSync(base, { withFileTypes: true })
				.map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
				.sort();
		} catch {
			return [];
		}
	};
	const cache = createAutocompleteCache(deps.commandNames, listDir);
	const isMenuOpen = (): boolean => {
		const input = deps.getInput();
		if (isSlashCommandMenuOpen(input.text, deps.commandNames)) return true;
		const mentionTyped = /(?:^|\s)@([A-Za-z0-9._~\-/]*)$/.exec(
			input.text.slice(0, input.cursor),
		)?.[1];
		if (mentionTyped === undefined) return false;
		const si = mentionTyped.lastIndexOf("/");
		const dir = si === -1 ? "" : mentionTyped.slice(0, si);
		const prefix = si === -1 ? mentionTyped : mentionTyped.slice(si + 1);
		const matches = listDir(dir).filter((entry) => entry.startsWith(prefix)).slice(0, 8);
		return matches.length > 0 && !(matches.length === 1 && matches[0] === prefix);
	};
	return { listDir, cache, isMenuOpen };
}
