// Pure command-palette logic: a registry of commands plus a query filter.
// The DOM layer (app.js) renders the result; everything here is testable.

export function createPalette(commands) {
	return {
		commands: [...commands],
		query: "",
		active: 0,
		open: false,
	};
}

/**
 * Rank commands by how well they match the query. Prefix matches win, then
 * substring matches, then word-boundary hits. The empty query returns all
 * commands in registration order.
 */
export function filterPalette(palette, query) {
	const q = query.trim().toLowerCase();
	const scored = palette.commands
		.map((command) => {
			const haystack = `${command.title} ${command.hint ?? ""}`.toLowerCase();
			if (!q) return { command, score: 0, order: 1 };
			if (haystack.startsWith(q)) return { command, score: 0, order: 0 };
			const index = haystack.indexOf(q);
			if (index !== -1) return { command, score: 1 + index, order: 2 };
			return null;
		})
		.filter(Boolean);
	scored.sort((a, b) => {
		if (a.order !== b.order) return a.order - b.order;
		if (a.score !== b.score) return a.score - b.score;
		return 0;
	});
	return scored.map((entry) => entry.command);
}
