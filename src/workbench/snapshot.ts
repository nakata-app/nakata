import { loadSessionMeta } from "../session/meta.ts";
import { listSessions, readSession } from "../session/store.ts";
import type { PersistedMessage, SessionListEntry } from "../session/types.ts";
import { loadUsage, type SessionUsage } from "../session/usage.ts";
import type { ActivityPhase, ToolCall } from "../types/core.ts";

const MAX_SESSIONS = 24;
const MAX_ACTIVITY_ITEMS = 12;
const MAX_DIFF_CHARS = 32_000;

export interface WorkbenchSession {
	id: string;
	seq?: number;
	title: string;
	updatedAt: number;
	state: "open-record" | "closed";
	turns: number;
	changedFiles: number;
}

export interface WorkbenchActivity {
	id: string;
	kind: "activity" | "tool" | "tool-result";
	label: string;
	detail?: string;
	phase?: ActivityPhase;
	status: "complete" | "error";
	when: string;
}

export interface WorkbenchChange {
	path: string;
	status: string;
	tracked: boolean;
}

/** A simplified chat message for the workbench chat pane: role + plain text.
 *  Tool calls/results are folded to a short one-liner so the pane reads as a
 *  conversation, not a raw event log. */
export interface WorkbenchChatMessage {
	role: "user" | "assistant" | "system" | "tool";
	text: string;
}

export interface WorkbenchDiff {
	path?: string;
	content: string;
	truncated: boolean;
}

export interface WorkbenchSnapshot {
	project: { cwd: string; name: string };
	generatedAt: number;
	sessions: WorkbenchSession[];
	selectedSession?: WorkbenchSession;
	activity: WorkbenchActivity[];
	chat: WorkbenchChatMessage[];
	changes: WorkbenchChange[];
	selectedFile?: string;
	diff: WorkbenchDiff;
}

export interface WorkbenchSnapshotOptions {
	cwd: string;
	selectedSessionId?: string;
	selectedFile?: string;
	include?: {
		sessions?: boolean;
		chat?: boolean;
		git?: boolean;
	};
}

export interface WorkbenchSnapshotDeps {
	listSessions?: (cwd: string, options: { limit: number; includeFirstUserLine: boolean }) => SessionListEntry[];
	readSession?: (id: string, cwd: string, maxTail: number) => PersistedMessage[];
	loadUsage?: (cwd: string, id: string) => SessionUsage;
	loadSessionMeta?: (cwd: string, id: string) => { title?: string };
	runGit?: (cwd: string, args: string[]) => { stdout: string; exitCode: number };
	now?: () => number;
}

function trimText(value: string, max = 96): string {
	const cleaned = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim();
	if (cleaned.length <= max) return cleaned;
	const slice = cleaned.slice(0, max - 1);
	const space = slice.lastIndexOf(" ");
	return `${space > max / 2 ? slice.slice(0, space) : slice}…`;
}

function titleFromFirstUserLine(raw: string | undefined): string {
	if (!raw) return "Untitled session";
	try {
		const parsed = JSON.parse(raw) as { content?: unknown };
		if (typeof parsed.content === "string") return trimText(parsed.content) || "Untitled session";
	} catch {
		// Old or malformed records still get a useful, safe label below.
	}
	return trimText(raw) || "Untitled session";
}

function git(cwd: string, args: string[]): { stdout: string; exitCode: number } {
	const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
	return {
		stdout: new TextDecoder().decode(result.stdout),
		exitCode: result.exitCode,
	};
}

function parseChanges(status: string): WorkbenchChange[] {
	return status
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const code = line.slice(0, 2).trim() || "?";
			const rawPath = line.slice(3).trim();
			const path = rawPath.includes(" -> ") ? rawPath.split(" -> ").at(-1)! : rawPath;
			return { path, status: code, tracked: code !== "??" };
		})
		.filter((change) => Boolean(change.path));
}

function toolDetail(call: ToolCall): string | undefined {
	const input = call.input;
	for (const key of ["command", "path", "file_path", "query", "url", "pattern"]) {
		if (typeof input[key] === "string" && input[key].trim()) return trimText(input[key], 140);
	}
	return undefined;
}

/** Fold persisted messages into a readable chat: user/assistant text kept as-is,
 *  tool calls/results collapsed to a short one-liner, empty/system noise dropped. */
function buildChat(messages: PersistedMessage[]): WorkbenchChatMessage[] {
	const out: WorkbenchChatMessage[] = [];
	for (const m of messages) {
		if (m.type === "user") {
			const text = typeof m.content === "string" ? m.content : "";
			if (text.trim()) out.push({ role: "user", text: text.trim() });
		} else if (m.type === "assistant") {
			const text = typeof m.content === "string" ? m.content : "";
			const calls = m.toolCalls ?? [];
			if (text.trim()) out.push({ role: "assistant", text: text.trim() });
			for (const c of calls) {
				out.push({ role: "tool", text: `→ ${c.name}` });
			}
		} else if (m.type === "tool_result") {
			const first = (m.content ?? "").split("\n")[0]?.slice(0, 80) ?? "";
			out.push({ role: "tool", text: `${m.isError ? "✗" : "✓"} ${m.toolName}${first ? `: ${first}` : ""}` });
		}
	}
	return out;
}

function buildActivity(messages: PersistedMessage[]): WorkbenchActivity[] {
	const toolResults = new Map<string, { name: string; error: boolean; content: string; timestamp: string }>();
	for (const message of messages) {
		if (message.type !== "tool_result") {
			continue;
		}
		toolResults.set(message.toolCallId, {
			name: message.toolName,
			error: Boolean(message.isError),
			content: message.content,
			timestamp: String(message.timestamp ?? ""),
		});
	}

	const items: WorkbenchActivity[] = [];
	for (const [index, message] of messages.entries()) {
		const when = String(message.timestamp ?? "");
		if (message.type === "assistant") {
			for (const [segmentIndex, segment] of (message.activity?.segments ?? []).entries()) {
				const label = trimText(segment.text ?? "");
				if (!label) continue;
				items.push({
					id: `activity-${index}-${segmentIndex}`,
					kind: "activity",
					label,
					phase: segment.phase,
					status: "complete",
					when,
				});
			}
			for (const call of message.toolCalls ?? []) {
				const result = toolResults.get(call.id);
				items.push({
					id: call.id,
					kind: result ? "tool-result" : "tool",
					label: call.name,
					detail: toolDetail(call) ?? (result?.content ? trimText(result.content, 140) : undefined),
					status: result?.error ? "error" : "complete",
					when: result?.timestamp || when,
				});
			}
		}
	}
	return items.slice(-MAX_ACTIVITY_ITEMS).reverse();
}

function boundedDiff(content: string): WorkbenchDiff {
	if (content.length <= MAX_DIFF_CHARS) return { content, truncated: false };
	return { content: `${content.slice(0, MAX_DIFF_CHARS)}\n\n… diff preview truncated`, truncated: true };
}

/**
 * Read-only projection of one project: it deliberately reads a bounded session
 * tail and Git's own output. It never creates a session, runs a worktree
 * mutation, or labels a past record as a currently-running agent.
 */
export function buildWorkbenchSnapshot(
	options: WorkbenchSnapshotOptions,
	deps: WorkbenchSnapshotDeps = {},
): WorkbenchSnapshot {
	const list = deps.listSessions ?? ((cwd, input) => listSessions(cwd, undefined, input));
	const read = deps.readSession ?? ((id, cwd, maxTail) => readSession(id, cwd, undefined, maxTail));
	const usage = deps.loadUsage ?? ((cwd, id) => loadUsage(cwd, id));
	const meta = deps.loadSessionMeta ?? ((cwd, id) => loadSessionMeta(cwd, id));
	const runGit = deps.runGit ?? git;
	const now = deps.now ?? Date.now;
	const includeSessions = options.include?.sessions ?? true;
	const includeChat = options.include?.chat ?? true;
	const includeGit = options.include?.git ?? true;
	const entries = includeSessions
		? list(options.cwd, { limit: MAX_SESSIONS, includeFirstUserLine: true })
		: [];
	const sessions = entries.map((entry) => {
		const sessionUsage = usage(options.cwd, entry.id);
		const sessionMeta = meta(options.cwd, entry.id);
		return {
			id: entry.id,
			seq: entry.seq,
			title: trimText(sessionMeta.title ?? titleFromFirstUserLine(entry.firstUserLine)),
			updatedAt: entry.mtimeMs,
			state: entry.closedAt === undefined ? "open-record" as const : "closed" as const,
			turns: sessionUsage.turns,
			changedFiles: sessionUsage.codeChanges.files,
		};
	});
	const selectedSession = sessions.find((session) => session.id === options.selectedSessionId) ?? sessions[0];
	const chatSessionId = selectedSession?.id ?? (includeSessions ? undefined : options.selectedSessionId);
	const messages = includeChat && chatSessionId ? read(chatSessionId, options.cwd, 120) : [];
	const changes = includeGit ? parseChanges(runGit(options.cwd, ["status", "--short"]).stdout) : [];
	const selectedFile = includeGit
		? (changes.find((change) => change.path === options.selectedFile)?.path ?? changes[0]?.path)
		: undefined;
	let diff: WorkbenchDiff = { content: "No uncommitted Git changes in this worktree.", truncated: false };
	if (includeGit && selectedFile) {
		const change = changes.find((candidate) => candidate.path === selectedFile)!;
		const result = change.tracked
			? runGit(options.cwd, ["diff", "--no-ext-diff", "--unified=3", "--", selectedFile])
			: runGit(options.cwd, ["diff", "--no-index", "--unified=3", "/dev/null", selectedFile]);
		const content = result.stdout || (change.tracked ? "No textual diff is available for this change." : "Untracked file preview is unavailable.");
		diff = { path: selectedFile, ...boundedDiff(content) };
	}
	return {
		project: { cwd: options.cwd, name: options.cwd.split("/").filter(Boolean).at(-1) ?? options.cwd },
		generatedAt: now(),
		sessions,
		selectedSession,
		activity: buildActivity(messages),
		chat: buildChat(messages),
		changes,
		selectedFile,
		diff,
	};
}
