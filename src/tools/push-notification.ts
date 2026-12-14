// Svelka PushNotification tool, surfaces a desktop notification to the user.
// Showing a notification is an external side effect, so this tool is NOT
// read-only for permission/plan-mode purposes.
import { spawnSync } from "node:child_process";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 4_096;

function escapeAppleScript(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export const pushNotificationTool: Tool = {
	name: "PushNotification",
	description:
		"Show a desktop notification to the user (title + body). On macOS this is a native banner; on other platforms it falls back to a terminal bell.",
	inputSchema: {
		type: "object",
		properties: {
			title: { type: "string", description: "Notification heading", minLength: 1, maxLength: MAX_TITLE_CHARS },
			body: { type: "string", description: "Notification message", minLength: 1, maxLength: MAX_BODY_CHARS },
			sound: { type: "boolean", description: "Play a notification sound (default true)" },
		},
		required: ["title", "body"],
		additionalProperties: false,
	},
	// External UI effect: must pass normal permission/plan-mode gating.
	readOnly: false,
	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const title = typeof input.title === "string" ? input.title.trim() : "";
		const body = typeof input.body === "string" ? input.body.trim() : "";
		const sound = input.sound === undefined ? true : input.sound === true;
		if (
			!title ||
			!body ||
			title.length > MAX_TITLE_CHARS ||
			body.length > MAX_BODY_CHARS
		) {
			return { content: "Invalid notification title/body", isError: true };
		}
		if (process.platform !== "darwin") {
			process.stdout.write("\x07");
			return {
				content:
					"Native desktop notifications are not supported on this platform; rang the terminal bell instead.",
			};
		}
		const soundClause = sound ? ' sound name "Ping"' : "";
		const script = `display notification "${escapeAppleScript(body)}" with title "${escapeAppleScript(title)}"${soundClause}`;
		const result = spawnSync("osascript", ["-e", script], {
			encoding: "utf8",
			timeout: 3_000,
			maxBuffer: 64 * 1024,
		});
		if (result.error) {
			const code = (result.error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				return { content: "Notification not sent: osascript is unavailable." };
			}
			return { content: `Notification not sent: ${result.error.message}` };
		}
		if (result.status !== 0 && result.status !== null) {
			return {
				content: `Notification not sent (osascript exit ${result.status}): ${(result.stderr ?? "").trim().slice(0, 1_000)}`,
			};
		}
		return { content: `Notification sent: ${title}` };
	},
};
