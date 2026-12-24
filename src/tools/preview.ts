import type { Tool } from "./types.ts";

export type PreviewMode = "preview" | "chart" | "source";
export type PreviewAction = "open" | "close";

export interface PreviewRequest {
	action: PreviewAction;
	path?: string;
	mode?: PreviewMode;
}

export const previewTool: Tool = {
	name: "Preview",
	readOnly: true,
	description:
		"Open, update, or close Nakata's live side preview panel for a local report, markdown, JSON, HTML, PDF, CSV, or image file (or 'benchmark' for the latest eval SONUC.md). Use this whenever you generate or want to show the user a visual report, chart, or document beside the chat.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["open", "close"],
				description: "Whether to open/update the preview panel or close it. Defaults to 'open'.",
			},
			path: {
				type: "string",
				description: "Local file path or 'benchmark' (required when action is 'open').",
			},
			mode: {
				type: "string",
				enum: ["preview", "chart", "source"],
				description: "Display mode in the side panel: rendered preview, numeric table chart, or raw source.",
			},
		},
	},
	async execute(input, ctx) {
		const action: PreviewAction = input.action === "close" ? "close" : "open";
		const modeRaw = typeof input.mode === "string" ? input.mode : undefined;
		const mode: PreviewMode | undefined =
			modeRaw === "preview" || modeRaw === "chart" || modeRaw === "source" ? modeRaw : undefined;
		const path = typeof input.path === "string" ? input.path.trim() : "";

		if (action === "open" && !path) {
			return { content: "Preview requires `path` (local file path or 'benchmark') when action='open'.", isError: true };
		}
		if (!ctx.preview) {
			return {
				content:
					action === "close"
						? "Preview panel is unavailable in headless mode."
						: `Preview panel is unavailable in headless mode. File ready at: ${path}`,
			};
		}
		try {
			const message = await ctx.preview({ action, path: path || undefined, mode });
			return { content: message };
		} catch (err) {
			return {
				content: err instanceof Error ? err.message : String(err),
				isError: true,
			};
		}
	},
};
