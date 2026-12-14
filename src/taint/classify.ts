// Taint Firewall, trust classification.
// The trust boundary: content that originates outside the user's own machine/
// repo is UNTRUSTED and must be scanned before it re-enters the model context.
// We classify by the tool that produced it, the cheapest reliable signal.

import type { TrustLevel } from "./types.ts";

// Tools whose output can carry attacker-controlled content.
const UNTRUSTED_TOOLS = new Set(["WebFetch", "WebSearch", "Fetch"]);
// File-content tools: a repo checkout, a downloaded PDF dump or a saved web
// page carries attacker-controlled text just as often as a web fetch does.
// Scanning them is cheap and the fence is non-destructive, so treat as untrusted.
const FILE_CONTENT_TOOLS = new Set(["Read", "Grep", "LS", "Glob"]);

export function classifyTool(toolName: string): TrustLevel {
	if (UNTRUSTED_TOOLS.has(toolName)) return "untrusted";
	// Any MCP tool response is from a third-party server: untrusted by default.
	if (toolName.startsWith("mcp__")) return "untrusted";
	// Shell output frequently includes remote data (curl, git fetch, logs).
	if (toolName === "Bash") return "untrusted";
	// File contents are attacker-controlled whenever the file came from outside.
	if (FILE_CONTENT_TOOLS.has(toolName)) return "untrusted";
	return "trusted";
}

const MAX_DEPTH = 16;
const MAX_EXTRACTED_CHARS = 4 * 1024 * 1024;
const TEXT_KEYS = ["text", "content", "output", "stdout", "result", "body"];

/** Best-effort extraction of the textual payload from a hook's tool_response. */
export function extractText(toolResponse: unknown): string {
	const parts: string[] = [];
	let remaining = MAX_EXTRACTED_CHARS;

	function append(text: string): void {
		if (!text) return;
		const part = text.slice(0, remaining);
		parts.push(part);
		remaining -= part.length;
	}

	function visit(value: unknown, depth: number): void {
		if (depth > MAX_DEPTH || remaining === 0 || value == null) return;
		if (typeof value === "string") {
			append(value);
		} else if (Array.isArray(value)) {
			for (let i = 0; i < value.length && remaining > 0; i++) {
				if (i > 0) append("\n");
				visit(value[i], depth + 1);
			}
		} else if (typeof value === "object") {
			const obj = value as Record<string, unknown>;
			for (const key of TEXT_KEYS) {
				if (!Object.hasOwn(obj, key) || obj[key] == null) continue;
				visit(obj[key], depth + 1);
				break;
			}
		}
	}

	visit(toolResponse, 0);
	return parts.join("");
}
