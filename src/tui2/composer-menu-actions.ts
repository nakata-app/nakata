// Composer slash-command and @-file autocomplete menu actions extracted from
// src/tui2/entry.ts (`menu-complete`, `menu-prev`, `menu-next`, `menu-submit`).

export type ComposerMenuActionType =
	| "menu-complete"
	| "menu-prev"
	| "menu-next"
	| "menu-submit";

export interface ComposerMenuDeps {
	getInput: () => { text: string; cursor: number };
	commandNames: readonly string[];
	listDir: (dir: string) => string[];
	getMenuIdx: () => number;
	setMenuIdx: (idx: number) => void;
	submit: (text: string) => void;
}

function matchMentionFiles(mentionTyped: string, listDir: (dir: string) => string[]): {
	dir: string;
	files: string[];
} {
	const si = mentionTyped.lastIndexOf("/");
	const dir = si === -1 ? "" : mentionTyped.slice(0, si);
	const prefix = si === -1 ? mentionTyped : mentionTyped.slice(si + 1);
	const files = listDir(dir)
		.filter((e) => e.startsWith(prefix))
		.slice(0, 8);
	return { dir, files };
}

function activeMenuMatchCount(deps: ComposerMenuDeps): number {
	const input = deps.getInput();
	const slashTyped = /^\/(\S*)$/.exec(input.text)?.[1];
	if (slashTyped !== undefined) {
		const slashCount = deps.commandNames.filter((n) => n.startsWith(slashTyped)).length;
		if (slashCount > 0) return slashCount;
	}
	const mentionTyped = /(?:^|\s)@([A-Za-z0-9._~\-/]*)$/.exec(
		input.text.slice(0, input.cursor),
	)?.[1];
	if (mentionTyped !== undefined) {
		return matchMentionFiles(mentionTyped, deps.listDir).files.length;
	}
	return 0;
}

/** Execute one composer autocomplete menu action. */
export function applyComposerMenuAction(
	type: ComposerMenuActionType,
	deps: ComposerMenuDeps,
): void {
	const input = deps.getInput();
	switch (type) {
		case "menu-complete": {
			const slashTyped = /^\/(\S*)$/.exec(input.text)?.[1];
			const slashMatches =
				slashTyped !== undefined
					? deps.commandNames.filter((n) => n.startsWith(slashTyped))
					: [];
			const mentionTyped = /(?:^|\s)@([A-Za-z0-9._~\-/]*)$/.exec(
				input.text.slice(0, input.cursor),
			)?.[1];
			const menuIdx = deps.getMenuIdx();
			if (slashMatches.length > 0) {
				const picked =
					slashMatches[Math.min(menuIdx, slashMatches.length - 1)] ?? slashMatches[0]!;
				input.text = `/${picked} `;
				input.cursor = input.text.length;
			} else if (mentionTyped !== undefined) {
				const { dir, files } = matchMentionFiles(mentionTyped, deps.listDir);
				if (files.length > 0) {
					const picked = files[Math.min(menuIdx, files.length - 1)] ?? files[0]!;
					const start = input.cursor - mentionTyped.length;
					const completed = `${dir ? `${dir}/` : ""}${picked}`;
					input.text =
						`${input.text.slice(0, start)}${completed}${input.text.slice(input.cursor)}`;
					input.cursor = start + completed.length;
				}
			}
			break;
		}
		case "menu-prev": {
			const count = activeMenuMatchCount(deps);
			if (count > 0) deps.setMenuIdx(Math.max(0, deps.getMenuIdx() - 1));
			break;
		}
		case "menu-next": {
			const count = activeMenuMatchCount(deps);
			if (count > 0) deps.setMenuIdx(Math.min(count - 1, deps.getMenuIdx() + 1));
			break;
		}
		case "menu-submit": {
			const slashTyped = /^\/(\S*)$/.exec(input.text)?.[1];
			const slashMatches =
				slashTyped !== undefined
					? deps.commandNames.filter((n) => n.startsWith(slashTyped))
					: [];
			if (slashMatches.length > 0) {
				const menuIdx = deps.getMenuIdx();
				const picked =
					slashMatches[Math.min(menuIdx, slashMatches.length - 1)] ?? slashMatches[0]!;
				deps.submit(`/${picked}`);
				input.text = "";
				input.cursor = 0;
			}
			break;
		}
	}
}
