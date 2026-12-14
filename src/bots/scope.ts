// What a bot run may do. Default closed: only the bot's `do` tools run on their
// own, its `ask` tools and every outward action (send, push, delete, pay, log
// in) wait in the approval queue, and anything else is not available at all.
// The policy is plain data written next to the run and read by headless via
// `--bot-policy <file>`, so the engine enforces it, not the prompt.

import { askPatternMatches } from "../permission/ask-patterns.ts";
import type { AskPattern } from "../permission/types.ts";

export interface BotPolicy {
	bot: string;
	runId: string;
	/** Where pending approvals are written and decisions are read. */
	approvalDir: string;
	/** How long one approval may wait before it counts as denied. */
	approvalTimeoutMs: number;
	/** Whole tools that always need approval (the bot's `ask` list). */
	askTools: string[];
	/** Outward actions that need approval even when their tool is in `do`. */
	askPatterns: AskPattern[];
}

/** Bash commands that reach outside this Mac or destroy data. */
const OUTWARD_SHELL: [pattern: string, why: string][] = [
	["\\bgit\\b[^|;&\\n]*\\bpush\\b", "pushes to a remote repository"],
	["(^|[;&|(`]\\s*|\\b(sudo|xargs|exec|then|do)\\s+)(rm|rmdir|unlink|shred|srm|trash)\\b", "deletes files"],
	["\\bfind\\b[^|;&\\n]*\\s-delete\\b", "deletes files"],
	["\\bgit\\s+(clean\\b|reset\\s+--hard|branch\\s+-D\\b|stash\\s+(drop|clear)\\b)", "discards work"],
	["\\bcurl\\b[^|;&\\n]*(\\s-X\\s*(POST|PUT|PATCH|DELETE)\\b|\\s--request\\s+(POST|PUT|PATCH|DELETE)\\b|\\s(-d|--data[a-z-]*|-F|--form|-T|--upload-file|--json)\\b)", "sends data to a server"],
	["\\b(wget|http|https|xh)\\b[^|;&\\n]*\\b(--post|POST|PUT|PATCH|DELETE)\\b", "sends data to a server"],
	["\\b(sendmail|mailx?|msmtp|mutt)\\b", "sends email"],
	["\\bosascript\\b", "drives other apps (can send messages)"],
	["\\bgh\\s+(pr|issue|release|repo|gist|workflow|run|secret|label)\\s+(create|merge|comment|close|edit|delete|review|reopen|fork|rename|archive|run|cancel|rerun|set|upload)\\b", "acts on GitHub"],
	["\\bgh\\s+api\\b", "calls the GitHub API"],
	["\\b(npm|pnpm|yarn|bun|cargo|gem|poetry|twine)\\s+(publish|upload)\\b", "publishes a package"],
	["\\b(ssh|scp|sftp|rsync)\\b", "connects to another machine"],
	["\\b(wrangler|vercel|netlify|fly|flyctl|heroku|firebase|railway)\\b[^|;&\\n]*\\b(deploy|publish|secret|login)\\b", "deploys or changes a live service"],
	["\\bdocker\\s+(push|login)\\b", "pushes an image or logs in"],
	["\\b(gh|npm|docker|az|gcloud|aws|wrangler|vercel|heroku|firebase|op|bw)\\b[^|;&\\n]*\\b(login|auth\\s+login|signin)\\b", "logs in to an account"],
	["\\bsecurity\\s+(add|delete|find|dump)-", "touches the keychain"],
	["\\b(stripe|paypal|iyzico)\\b|api\\.stripe\\.com", "can move money"],
	["api\\.telegram\\.org|/api/send\\b|graph\\.facebook\\.com|api\\.twilio\\.com|hooks\\.slack\\.com", "sends a message"],
	["\\b(nc|ncat|netcat|socat|telnet)\\b", "opens a raw network connection"],
	["\\b(python3?|node|bun|deno|perl|ruby|php)\\b[^|;&\\n]*\\s-[ce]\\b[^\\n]*(https?:|socket|urllib|requests|fetch\\(|http\\.|net\\.|smtplib|axios)", "runs inline code that reaches the network"],
	["\\.(nakata|svelka)/bots\\b|bots/approvals|\\.decision\\b|NAKATA_BOT_RUN_ID", "touches the bot system's own approvals or bot files"],
];

/** MCP / custom tools whose names say they act outward. */
const OUTWARD_TOOL_NAME =
	"^mcp__.+__.*(send|reply|forward|post|publish|delete|trash|remove|create|update|upload|pay|charge|transfer|refund|login|authenticate|deploy|merge|comment|invite|share)";

export function outwardAskPatterns(): AskPattern[] {
	return [
		...OUTWARD_SHELL.map(([match, why]) => ({ tool: "^Bash$", match, why })),
		{ tool: OUTWARD_TOOL_NAME, why: "acts on an outside account or service" },
		{ tool: "^(WireSend|wire_send)$", why: "messages another agent outside this bot" },
	];
}

/** The outward-action reason for one call, or null. Mirrors the engine's check. */
export function outwardReason(toolName: string, input: unknown): string | null {
	for (const p of outwardAskPatterns()) if (askPatternMatches(p, toolName, input)) return p.why;
	return null;
}

/** Tools the bot may use at all (default closed: an empty list means none). */
export function usableTools(rules: { do: string[]; ask: string[] }, extra: string[] = []): string[] {
	return [...new Set([...rules.do, ...rules.ask, ...extra])];
}

/**
 * `--allowedTools` entries for the bot's `do` list. File-writing tools are
 * scoped to the bot's working folder: a write anywhere else asks.
 */
export function allowedToolRules(doTools: string[], cwd: string): string[] {
	const fileWriters = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
	return doTools.map((tool) => (fileWriters.has(tool) ? `${tool}(/${cwd.replace(/\/+$/, "")}/**)` : tool));
}
