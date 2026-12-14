// Ask patterns: calls that must wait for approval even when their tool is
// allowed (see PermissionConfig.askPatterns). Kept dependency-free so the
// engine and the bot policy builder share one matcher.

import type { AskPattern } from "./types.ts";

export function askPatternSubject(toolName: string, input: unknown): string {
	if (toolName === "Bash" && input && typeof input === "object") {
		const command = (input as { command?: unknown }).command;
		return typeof command === "string" ? command : "";
	}
	try {
		return JSON.stringify(input) ?? "";
	} catch {
		return "";
	}
}

export function askPatternMatches(p: AskPattern, toolName: string, input: unknown): boolean {
	try {
		if (!new RegExp(p.tool).test(toolName)) return false;
		return p.match === undefined || new RegExp(p.match, "i").test(askPatternSubject(toolName, input));
	} catch {
		return false; // a malformed pattern never matches
	}
}
