// Svelka LSP tool, lets the model query a language server for code navigation:
// where a symbol is defined, who references it, its type/docs on hover, and the
// symbols a file declares. Without this the model can only grep. The actual work
// is done by the entrypoint-wired ctx.lspNavigate (backed by LspManager); this
// tool validates input, resolves the path, and converts 1-based line/character
// (what the model reads in diagnostics and editors) to the 0-based positions LSP
// expects.

import { isAbsolute, join } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const ACTIONS = ["definition", "references", "hover", "documentSymbol", "workspaceSymbol"] as const;
type Action = (typeof ACTIONS)[number];

export const lspTool: Tool = {
	name: "LSP",
	description:
		"Query a language server about code (faster and more precise than grep). Actions:\n" +
		"- definition: where the symbol at a position is defined\n" +
		"- references: every place the symbol at a position is used\n" +
		"- hover: the type signature / documentation of the symbol at a position\n" +
		"- documentSymbol: all symbols (functions, classes, ...) declared in a file\n" +
		"- workspaceSymbol: every symbol in the project whose name matches a query\n" +
		"line and character are 1-based (as shown in diagnostics and editors) and are " +
		"required for definition/references/hover; documentSymbol needs only file; " +
		"workspaceSymbol needs query plus file (any project file of that language, to " +
		"pick the server). Language servers start automatically for installed toolchains " +
		"(TypeScript, Rust, C/C++, ...); a file type with no server returns a clear message.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: [...ACTIONS],
				description: "Which query to run.",
			},
			file: {
				type: "string",
				description: "Path to the file (absolute, or relative to the working directory).",
			},
			line: {
				type: "number",
				description: "1-based line of the symbol (required for definition/references/hover).",
			},
			character: {
				type: "number",
				description: "1-based column of the symbol (required for definition/references/hover).",
			},
			query: {
				type: "string",
				description: "Symbol name to search project-wide (required for workspaceSymbol).",
			},
		},
		required: ["action", "file"],
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const action = input.action as Action;
		if (!ACTIONS.includes(action)) {
			return { content: `action must be one of: ${ACTIONS.join(", ")}`, isError: true };
		}
		const file = typeof input.file === "string" ? input.file.trim() : "";
		if (!file) {
			return { content: "file is required and must be a non-empty string", isError: true };
		}
		if (!ctx.lspNavigate) {
			return {
				content: "LSP is not available in this session (no language server wired).",
				isError: true,
			};
		}

		// workspaceSymbol is a positionless project-wide search: it needs a query,
		// not a location. The others (except documentSymbol) need a 1-based position.
		let query: string | undefined;
		if (action === "workspaceSymbol") {
			query = typeof input.query === "string" ? input.query.trim() : "";
			if (!query) {
				return { content: "workspaceSymbol requires a non-empty 'query'", isError: true };
			}
		}

		let line = 0;
		let character = 0;
		if (action === "definition" || action === "references" || action === "hover") {
			if (typeof input.line !== "number" || typeof input.character !== "number") {
				return {
					content: `${action} requires 1-based 'line' and 'character'`,
					isError: true,
				};
			}
			// 1-based (model) -> 0-based (LSP).
			line = Math.max(0, Math.floor(input.line) - 1);
			character = Math.max(0, Math.floor(input.character) - 1);
		}

		const absPath = isAbsolute(file) ? file : join(ctx.cwd, file);
		try {
			const result = await ctx.lspNavigate(action, absPath, line, character, query);
			return { content: result };
		} catch (err) {
			return {
				content: `LSP ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
