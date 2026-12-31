// Pure fold of EngineEvents into the TUI display model. No React, no I/O, so it
// is unit-testable in isolation. The same engine event stream that headless
// prints line-by-line is here accumulated into streaming DisplayMessages.

import { diffLines } from "diff";
import { sentenceIsComplete } from "../../agent/activity.ts";
import type { EngineEvent } from "../../agent/engine.ts";
import { userRequestText } from "../../agent/user-request.ts";
import {
	compactPromptText,
	formatCountdown,
	shortScheduleCadence,
} from "../../tasks/schedule-summary.ts";
import { backgroundLabelFor } from "../../tools/bg-process.ts";
import type { ConversationMessage } from "../../types/core.ts";
import type { DisplayMessage, TurnTool } from "./types.ts";

function shorten(s: string, max = 100): string {
	const oneLine = s.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Max chars of live partial tool output kept on a RUNNING tool card. The
 *  sealed tool_result replaces it; the cap only bounds the transient stream. */
const PARTIAL_OUTPUT_DISPLAY_CAP = 8_000;

/**
 * Max chars of a tool result kept in DisplayMessage. The engine still holds the
 * full (capToolResult) payload for the model; the TUI only needs enough for the
 * collapsed first-line + ctrl+o 40-line expand. Without this, Zeus fan-outs
 * leave 100s of KB per Grep/Read card in React state and every status tick
 * re-walks them (spinner + elapsed both freeze).
 */
export const DISPLAY_RESULT_CHARS = 200_000;
export const TOOL_DIFF_INPUT_CHARS = 100_000;
export const DISPLAY_STREAM_CHARS = 120_000;

/** Concatenate a streamed delta onto an existing buffer without letting the
 *  intermediate string grow unbounded (O(N^2) copy guard). Only the tail that
 *  can actually render is kept; forDisplayStreamText truncates to the same
 *  budget, so nothing visible is lost. */
export function appendTail(prev: string, next: string): string {
	if (prev.length + next.length <= DISPLAY_STREAM_CHARS) return prev + next;
	return (prev + next).slice(-DISPLAY_STREAM_CHARS);
}
const DISPLAY_STREAM_PREFIX = "[earlier text hidden from live display]\n";
// Match Ink's 20fps paint budget. Provider chunks are still coalesced into one
// bounded event and live text stays capped at 24k, so React never sees a
// per-token update or an unbounded string. The old 400ms gate reduced the UI to
// 2.5fps even though the renderer already throttles paints to 50ms; that was the
// visible "flush in chunks" freeze. Boundary events continue to flush at once.
export const STREAM_RENDER_INTERVAL_MS = 50;

// Solid keeps its existing fine-grained cadence.
export const STREAM_RENDER_INTERVAL_MS_SOLID = 48;

/** The first visible stream delta is latency-sensitive; later deltas remain on
 * the bounded cadence that protects Ink/JSC from render-driven RSS growth. */
export function shouldFlushFirstStreamFrame(
	hasFlushedVisibleFrame: boolean,
	event: EngineEvent,
): boolean {
	return (
		!hasFlushedVisibleFrame &&
		(event.type === "text" || event.type === "thinking") &&
		Boolean(event.content)
	);
}

export function forDisplayStreamText(text: string): string {
	if (text.length <= DISPLAY_STREAM_CHARS) return text;
	const budget = DISPLAY_STREAM_CHARS - DISPLAY_STREAM_PREFIX.length - 4;
	let start = text.length - budget;
	// Never start on the low half of a UTF-16 surrogate pair.
	const code = text.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start++;
	// Prefer a complete line so inline markdown tokens are not cut in half.
	const nextLine = text.indexOf("\n", start);
	if (nextLine !== -1) start = nextLine + 1;
	const dropped = text.slice(0, start);
	const insideFence = (dropped.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;
	return `${DISPLAY_STREAM_PREFIX}${insideFence ? "```\n" : ""}${text.slice(start)}`;
}

/**
 * Coalesce adjacent stream deltas before React sees them. Providers may emit tens
 * of thousands of tiny text/thinking events per response; retaining one object per
 * chunk while the renderer is busy can exhaust memory. Boundary events stay in
 * exact order and prevent merging across tool calls/results.
 */
export function coalescePendingEngineEvent(
	queue: EngineEvent[],
	event: EngineEvent,
): void {
	const last = queue[queue.length - 1];
	if (
		(event.type === "text" || event.type === "thinking") &&
		last?.type === event.type &&
		event.content
	) {
		// O(N^2) guard: each delta re-copies the whole accumulated string, so a
		// single large stream message balloons to GBs of transient copies and
		// GC-thrashes the heap (footprint 16GB -> macOS jetsam SIGKILL). Display
		// already truncates to DISPLAY_STREAM_CHARS via forDisplayStreamText, so
		// keeping only the tail here is safe and consistent with what renders.
		const merged = (last.content ?? "") + event.content;
		queue[queue.length - 1] = {
			...last,
			content:
				merged.length <= DISPLAY_STREAM_CHARS
					? merged
					: merged.slice(merged.length - DISPLAY_STREAM_CHARS),
		};
		return;
	}
	queue.push({ ...event });
}

/** Count \\n in s without allocating a split array (O(n), one pass). */
export function countLines(s: string): number {
	if (s.length === 0) return 0;
	let n = 1;
	for (let i = 0; i < s.length; i++) {
		if (s.charCodeAt(i) === 10) n++;
	}
	return n;
}

// Undo wrapUntrustedContent() for DISPLAY only. query.ts wraps external tool
// results (WebFetch/WebSearch/Fetch) in an "[EXTERNAL UNTRUSTED CONTENT ...]"
// spotlight boundary so the MODEL treats tool output as data; the model still
// gets that wrapped form. But in the transcript the boundary text became the
// first "detail" line of the tool card, hiding the real output. Strip it for
// the display so the flow reads like a normal CLI. Anything
// svelka appends AFTER the boundary (shadow priors) is kept.
const TAINT_HEAD_RE = /^\[EXTERNAL UNTRUSTED CONTENT from [^\]]*\]\n\n/;
const TAINT_END_MARK = "\n\n[END EXTERNAL UNTRUSTED CONTENT]";
export function stripTaintWrapper(s: string): string {
	if (!TAINT_HEAD_RE.test(s)) return s;
	const body = s.replace(TAINT_HEAD_RE, "");
	const endIdx = body.indexOf(TAINT_END_MARK);
	if (endIdx < 0) return body;
	return body.slice(0, endIdx) + body.slice(endIdx + TAINT_END_MARK.length);
}

/** Cap tool output for the display model; preserve original line count. */
export function forDisplayResult(rawContent: string): {
	result: string;
	resultLineCount: number;
} {
	const content = stripTaintWrapper(rawContent);
	const resultLineCount = countLines(content);
	if (content.length <= DISPLAY_RESULT_CHARS) {
		return { result: content, resultLineCount };
	}
	const kept = content.slice(0, DISPLAY_RESULT_CHARS);
	const dropped = content.length - kept.length;
	return {
		result: `${kept}\n\n[display truncated: ${dropped} more characters omitted]`,
		resultLineCount,
	};
}

const BARE_HINT_KEYS =
	/^(server|name|id|target|path|file|summary|objective|goal|message|prompt|title|reason)$/i;
const PROSE_HINT_KEYS = /^(summary|objective|goal|message|prompt|title|reason)$/i;
const PREFERRED_PREVIEW_KEYS = [
	"summary",
	"objective",
	"goal",
	"command",
	"query",
	"path",
	"file_path",
	"url",
	"message",
	"prompt",
	"title",
	"reason",
	"to",
	"target",
	"name",
	"id",
] as const;

function unescapeJsonFragment(raw: string): string {
	return raw
		.replace(/\\(["\\/bfnrt])/g, (_, ch: string) => {
			switch (ch) {
				case "n":
				case "r":
				case "t":
					return " ";
				case "b":
				case "f":
					return "";
				default:
					return ch;
			}
		})
		.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		)
		.replace(/\\$/, "")
		.replace(/\s+/g, " ")
		.trim();
}

function clipHintValue(s: string, maxLen = 240): string {
	const clean = s.replace(/\s+/g, " ").trim();
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/** Turn a tool's raw argument preview into a short human hint, never raw JSON.
 *  {"server":"wire"}        -> "wire"        (single value collapses)
 *  {"limit":3}              -> "limit: 3"    (single key: value)
 *  {"query":"...","n":2}    -> "query: …"    (first meaningful key)
 *  truncated {"summary":... -> clean unescaped value, never raw braces
 *  non-JSON preview         -> the preview's first line, trimmed
 *  Returns "" when there's nothing worth showing. */
export function humanArgHint(preview: string): string {
	const p = preview.trim();
	if (!p || p === "{}" || p === "[]") return "";
	if (p.startsWith("{")) {
		try {
			const obj = JSON.parse(p) as Record<string, unknown>;
			const keys = Object.keys(obj);
			if (keys.length === 0) return "";
			const fmt = (v: unknown): string => {
				if (Array.isArray(v)) return `[${v.length} item${v.length === 1 ? "" : "s"}]`;
				if (v !== null && typeof v === "object") return "{…}";
				const s = typeof v === "string" ? v : JSON.stringify(v);
				return clipHintValue(s);
			};
			for (const preferred of PREFERRED_PREVIEW_KEYS) {
				if (!(preferred in obj)) continue;
				const raw = obj[preferred];
				if (typeof raw === "string" && raw.trim()) {
					const val = clipHintValue(raw);
					if (val) return BARE_HINT_KEYS.test(preferred) ? val : `${preferred}: ${val}`;
				}
			}
			const k = keys[0]!;
			const v = fmt(obj[k]);
			if (!v) return "";
			if (keys.length === 1) {
				return BARE_HINT_KEYS.test(k) ? v : `${k}: ${v}`;
			}
			return PROSE_HINT_KEYS.test(k) && typeof obj[k] === "string" ? v : `${k}: ${v}`;
		} catch {
			for (const preferred of PREFERRED_PREVIEW_KEYS) {
				const prefRe = new RegExp(`"${preferred}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`);
				const prefMatch = prefRe.exec(p);
				if (prefMatch) {
					const val = clipHintValue(unescapeJsonFragment(prefMatch[1] ?? ""));
					if (val) return BARE_HINT_KEYS.test(preferred) ? val : `${preferred}: ${val}`;
				}
			}
			const strMatch = p.match(/^\{\s*"([^"\\]+)"\s*:\s*"((?:\\.|[^"\\])*)/);
			if (strMatch) {
				const k = strMatch[1]!;
				const val = clipHintValue(unescapeJsonFragment(strMatch[2] ?? ""));
				if (!val) return "";
				return BARE_HINT_KEYS.test(k) ? val : `${k}: ${val}`;
			}
			const primMatch = p.match(/^\{\s*"([^"\\]+)"\s*:\s*(-?\d+(?:\.\d+)?|true|false)/);
			if (primMatch) {
				return `${primMatch[1]!}: ${primMatch[2]!}`;
			}
			return "";
		}
	}
	if (p.startsWith("[")) {
		try {
			const parsed = JSON.parse(p);
			if (Array.isArray(parsed)) {
				return parsed.length > 0
					? `[${parsed.length} item${parsed.length === 1 ? "" : "s"}]`
					: "";
			}
		} catch {
			if (/^\[\s*[{"\d\-tfn]/.test(p)) return "";
		}
	}
	return p.split("\n")[0]!.slice(0, 48);
}

/**
 * A human-readable preview of a tool call, the salient argument per tool (file
 * path for Read/Edit, command for Bash, query for Grep/Glob, etc.) instead of raw
 * JSON, labelling tool cards. Never returns raw JSON braces in fallback paths.
 */
export function toolPreview(name: string, input: unknown): string {
	const o = (input ?? {}) as Record<string, unknown>;
	const str = (k: string): string | undefined =>
		typeof o[k] === "string" ? (o[k] as string) : undefined;
	switch (name) {
		case "Read":
		case "Edit":
		case "Write":
		case "MultiEdit":
			return str("file_path") ?? "";
		case "NotebookEdit":
			return str("notebook_path") ?? "";
		case "Bash": {
			const cmd = str("command") ?? "";
			const cwd = str("cwd")?.trim();
			return cwd && cmd ? `${cmd} (in ${cwd})` : cmd;
		}
		case "Grep":
		case "Glob":
			return str("pattern") ?? "";
		case "LS":
			return str("path") ?? "";
		case "WebFetch":
			return str("url") ?? "";
		case "WebSearch":
			return str("query") ?? "";
		case "TaskCreate":
			return str("subject") ?? "";
		case "TaskUpdate": {
			const id = str("taskId") ?? "";
			const st = str("status");
			return st ? `${id} → ${st}` : id;
		}
		case "Agent":
			return str("description") ?? str("prompt") ?? "";
		case "Zeus":
		case "Nest":
			return Array.isArray(o.tasks) ? `${o.tasks.length} worker(s)` : "";
		case "AskUserQuestion": {
			const qs = Array.isArray(o.questions)
				? (o.questions as Array<Record<string, unknown>>)
				: [];
			const first = qs[0];
			const q = typeof first?.question === "string" ? first.question : "";
			return qs.length > 1 ? `${q} (+${qs.length - 1} more)` : q;
		}
		case "TodoWrite": {
			const todos = Array.isArray(o.todos)
				? (o.todos as Array<Record<string, unknown>>)
				: [];
			const active = todos.find((t) => t.status === "in_progress");
			const label =
				typeof active?.content === "string" ? active.content : undefined;
			return label ?? `${todos.length} item(s)`;
		}
		case "TaskGet":
		case "TaskStop":
		case "TaskOutput":
			return str("taskId") ?? "";
		case "TaskList":
		case "CronList":
		case "EnterPlanMode":
			return "";
		case "SendMessage":
			return str("agent_id") ?? "";
		case "Memory": {
			const action = str("action") ?? "";
			const name = str("name");
			return name ? `${action} ${name}` : action;
		}
		case "Skill":
			return str("skill") ?? "";
		case "SlashCommand":
			return str("command") ?? "";
		case "CronCreate": {
			const label = str("label")?.trim() ?? "";
			const expr = str("cron_expr")?.trim();
			const prompt = str("prompt")?.trim();
			const cadence = expr ? shortScheduleCadence({ cronExpression: expr }) : "";
			const summary = prompt ? `"${compactPromptText(prompt, 44)}"` : "";
			return [label, cadence, summary].filter(Boolean).join(" · ");
		}
		case "CronDelete":
			return str("label") ?? "";
		case "Schedule": {
			const action = str("action") ?? "create";
			if (action === "list") return "list";
			if (action === "cancel") return `cancel ${str("id") ?? ""}`.trim();
			const id = str("id")?.trim();
			const cron = str("cronExpression")?.trim();
			const rawDur = (input as Record<string, unknown> | null | undefined)?.durationSeconds;
			const cadence = cron
				? shortScheduleCadence({ cronExpression: cron })
				: typeof rawDur === "number" && Number.isFinite(rawDur) && rawDur > 0
					? `in ${formatCountdown(rawDur * 1000)}`
					: "timer";
			const prompt = str("prompt")?.trim();
			const summary = prompt ? `"${compactPromptText(prompt, 44)}"` : "";
			return [id, cadence, summary].filter(Boolean).join(" · ");
		}
		case "ScheduleWakeup": {
			const rawDelay = (input as Record<string, unknown> | null | undefined)?.delaySeconds;
			const delay =
				typeof rawDelay === "number" && Number.isFinite(rawDelay) && rawDelay > 0
					? `in ${formatCountdown(rawDelay * 1000)}`
					: "";
			const reason = str("reason")?.trim();
			const prompt = str("prompt")?.trim();
			const detail = reason || (prompt ? `"${compactPromptText(prompt, 40)}"` : "");
			return [delay, detail].filter(Boolean).join(" · ");
		}
		case "ScheduleTask": {
			const action = str("action")?.trim() ?? "";
			if (action === "list") return "list";
			const name = str("name")?.trim();
			if (action === "cancel") return name ? `cancel ${name}` : "cancel";
			const repeat = str("repeat")?.trim();
			const time = str("time")?.trim();
			const when = [repeat, time].filter(Boolean).join(" ");
			const instr = str("instructions")?.trim();
			const summary = instr ? `"${compactPromptText(instr, 40)}"` : "";
			return [name, when, summary].filter(Boolean).join(" · ");
		}
		case "Workflow": {
			const script = str("script") ?? "";
			const match = script.match(/name:\s*['"]([^'"]+)['"]/);
			return match ? match[1] : (script.split("\n")[0] ?? "");
		}
		case "ExitPlanMode":
			return (str("plan") ?? "").split("\n")[0] ?? "";
		case "ToolSearch":
			return str("query") ?? "";
		case "KillBash":
		case "BashOutput": {
			const id = str("bash_id") ?? "";
			const label = id ? backgroundLabelFor(id) : undefined;
			return label ? `${id} (${label})` : id;
		}
		case "Monitor":
			return str("command") ?? "";
		case "Fleet":
			return str("goal") ?? "";
		case "PushNotification":
			return str("title") ?? "";
		case "EnterWorktree":
			return str("branch") ?? "";
		case "ExitWorktree":
			return str("path") ?? "";
		case "StructuredOutput":
			return "";
		case "REPL": {
			const code = str("code") ?? "";
			return code.split("\n")[0] ?? "";
		}
		case "RecordRefusal":
			return str("decision") ?? "";
		case "VerifyPlanExecution": {
			const successes = Array.isArray(o.successes) ? o.successes.length : 0;
			const failures = Array.isArray(o.failures) ? o.failures.length : 0;
			return `${successes} ok, ${failures} failed`;
		}
		case "UpdateWorkState":
			return (str("summary") ?? str("objective") ?? "").split("\n")[0] ?? "";
		case "SetGoal":
			return (str("goal") ?? str("objective") ?? "").split("\n")[0] ?? "";
		case "WireSend":
		case "mcp__wire__wire_send": {
			const to = str("to")?.trim() ?? "";
			const msg = (str("message") ?? "").trim();
			const kind = str("msgType") ?? str("msg_type");
			if (to && msg) return `${to} · ${msg}`;
			if (to) return kind ? `${to} · ${kind}` : to;
			return msg;
		}
		case "WireDiscover":
		case "WireWhoami":
		case "mcp__wire__wire_discover":
		case "mcp__wire__wire_whoami":
			return "";
		default: {
			const keys = Object.keys(o);
			if (keys.length === 0) return "";
			if (!name.startsWith("mcp__")) {
				for (const preferred of PREFERRED_PREVIEW_KEYS) {
					const val = str(preferred)?.trim();
					if (val) return val.split("\n")[0] ?? "";
				}
			}
			const first = keys[0]!;
			const val = o[first];
			const valStr =
				typeof val === "string"
					? (val.split("\n")[0] ?? "")
					: Array.isArray(val)
						? `${val.length} item(s)`
						: val && typeof val === "object"
							? `${Object.keys(val as object).length} field(s)`
							: String(val);
			return keys.length > 1
				? `${first}: ${valStr} (+${keys.length - 1} more)`
				: `${first}: ${valStr}`;
		}
	}
}

/**
 * A +/- diff for the edit-family tools, built from the call INPUT so the TUI can
 * show a coloured diff card the moment the edit is requested: Edit pairs old→new,
 * Write shows the whole new content as additions, MultiEdit concatenates its edits.
 * Returns undefined for non-edit tools (no diff card).
 */
export function toolDiff(name: string, input: unknown): string | undefined {
	const o = (input ?? {}) as Record<string, unknown>;
	const diffInputSize =
		name === "MultiEdit" && Array.isArray(o.edits)
			? (o.edits as Record<string, unknown>[]).reduce(
					(total, edit) =>
						total +
						(typeof edit.old_string === "string" ? edit.old_string.length : 0) +
						(typeof edit.new_string === "string" ? edit.new_string.length : 0),
					0,
				)
			: (typeof o.old_string === "string" ? o.old_string.length : 0) +
				(typeof o.new_string === "string" ? o.new_string.length : 0) +
				(typeof o.content === "string" ? o.content.length : 0);
	if (diffInputSize > TOOL_DIFF_INPUT_CHARS) {
		const countLines = (s: string): string[] => {
			if (!s) return [];
			const ls = s.split("\n");
			if (ls.length > 1 && ls[ls.length - 1] === "") ls.pop();
			return ls;
		};
		const deltaLines = (oldS: string, newS: string): { add: number; del: number } => {
			const counts = new Map<string, number>();
			for (const line of countLines(oldS)) counts.set(line, (counts.get(line) ?? 0) + 1);
			let add = 0;
			for (const line of countLines(newS)) {
				const rem = counts.get(line) ?? 0;
				if (rem > 0) counts.set(line, rem - 1);
				else add += 1;
			}
			let del = 0;
			for (const rem of counts.values()) del += rem;
			return { add, del };
		};
		let add = 0;
		let del = 0;
		if (name === "Write") {
			add = countLines(typeof o.content === "string" ? o.content : "").length;
		} else if (name === "Edit") {
			const d = deltaLines(
				typeof o.old_string === "string" ? o.old_string : "",
				typeof o.new_string === "string" ? o.new_string : "",
			);
			add = d.add;
			del = d.del;
		} else if (name === "MultiEdit" && Array.isArray(o.edits)) {
			for (const e of o.edits as Record<string, unknown>[]) {
				const d = deltaLines(
					typeof e.old_string === "string" ? e.old_string : "",
					typeof e.new_string === "string" ? e.new_string : "",
				);
				add += d.add;
				del += d.del;
			}
		}
		return add > 0 || del > 0
			? `[diff preview omitted: ${diffInputSize} input characters (+${add} -${del})]`
			: `[diff preview omitted: ${diffInputSize} input characters]`;
	}
	const plus = (s: string): string[] =>
		s ? s.split("\n").map((l) => `+${l}`) : [];
	// One edit's diff: a real line-level LCS (Myers) diff via the `diff` package —
	// the same algorithm family Studio Code (Monaco) and WordPress (Text_Diff) use.
	// Each change object carries added/removed flags; we render -old / +new so an
	// edit touching one line in a block reports +1/-1, not the whole block.
	const editLines = (oldS: string, newS: string): string[] => {
		const changes = diffLines(oldS, newS);
		const out: string[] = [];
		for (const c of changes) {
			// diffLines keeps the trailing newline on each change's value; split and
			// drop the empty tail so we prefix exactly the real lines.
			const lines = c.value.split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			for (const l of lines) {
				if (c.added) out.push(`+${l}`);
				else if (c.removed) out.push(`-${l}`);
			}
		}
		return out;
	};
	if (name === "Edit") {
		const oldS = typeof o.old_string === "string" ? o.old_string : "";
		const newS = typeof o.new_string === "string" ? o.new_string : "";
		const lines = editLines(oldS, newS);
		return lines.length ? lines.join("\n") : undefined;
	}
	if (name === "Write") {
		const c = typeof o.content === "string" ? o.content : "";
		return c ? plus(c).join("\n") : undefined;
	}
	if (name === "MultiEdit") {
		const edits = Array.isArray(o.edits)
			? (o.edits as Record<string, unknown>[])
			: [];
		const lines: string[] = [];
		for (const e of edits) {
			lines.push(
				...editLines(
					typeof e.old_string === "string" ? e.old_string : "",
					typeof e.new_string === "string" ? e.new_string : "",
				),
			);
		}
		return lines.length ? lines.join("\n") : undefined;
	}
	return undefined;
}

/**
 * Append assistant `text` to the live turn. A turn is a single `assistant`
 * DisplayMessage carrying text + thinking. A tool card seals a complete
 * sentence. If it interrupts an unfinished sentence, that one mutable assistant
 * row moves after the card so later text can finish the sentence without
 * splitting it into two paragraphs.
 * Shared by the live reducer (applyEngineEvent) and the persisted-transcript
 * reconstruction (persistedToDisplay) so the two paths can never diverge.
 */

/**
 * Index of the last live assistant turn, or -1. Walks back over transparent
 * interleaved cards (steered user message, fleetGroup, system) so a turn's
 * continuation rejoins it; a real (non-steered) user message ends the turn's
 * reach. Tool rows are transparent when a live assistant exists below them
 * (suspend/resume flow: tool card inserted between split halves of one
 * sentence), otherwise they seal the block.
 */
function lastLiveTurnIndex(messages: DisplayMessage[]): number {
	// First pass: find the last live assistant row anywhere.
	let _lastLiveAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.kind === "assistant" && m.live) {
			_lastLiveAssistant = i;
			break;
		}
	}
	// Walk backward to find which row is reachable from the tail.
	let _passedTool = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.kind === "assistant" && m.live) return i;
		if (m.kind === "user" && !m.steered) return -1;
		// Tool rows: transparent only if a live assistant row exists below
		// them (the row was moved below the tool card for sentence resume).
		if (m.kind === "tool" || m.kind === "toolGroup") {
			_passedTool = true;
			continue;
		}
		// Other interleaved cards remain transparent to the live turn.
		if (
			m.kind === "thinking" ||
			m.kind === "fleetGroup" ||
			m.kind === "system" ||
			(m.kind === "user" && m.steered)
		) {
			continue;
		}
	}
	return -1;
}

function appendTurnText(
	messages: DisplayMessage[],
	text: string,
	createdAt?: number,
): DisplayMessage[] {
	const idx = lastLiveTurnIndex(messages);
	if (idx >= 0) {
		return messages.map((m, i) =>
			i === idx && m.kind === "assistant"
				? { ...m, text: forDisplayStreamText(appendTail(m.text, text)) }
				: m,
		);
	}
	return [
		...messages,
		{
			kind: "assistant",
			text: forDisplayStreamText(text),
			createdAt: createdAt ?? Date.now(),
			live: true,
		},
	];
}

function appendTurnThinking(
	messages: DisplayMessage[],
	text: string,
	createdAt?: number,
): DisplayMessage[] {
	// Thinking stays glued to its turn: streamed into the live assistant's
	// `thinking` field (collapsed header, expandable), never a standalone
	// kind:"thinking" row. A turn with no text yet opens as assistant("").
	const idx = lastLiveTurnIndex(messages);
	if (idx >= 0) {
		return messages.map((m, i) =>
			i === idx && m.kind === "assistant"
				? {
						...m,
						thinking: forDisplayStreamText(appendTail(m.thinking ?? "", text)),
					}
				: m,
		);
	}
	return [
		...messages,
		{
			kind: "assistant",
			text: "",
			thinking: forDisplayStreamText(text),
			createdAt: createdAt ?? Date.now(),
			live: true,
		},
	];
}

// A tool call's args are still streaming (not sealed). Attach a "writing N
// chars" marker to the live assistant turn so a big Edit/Write shows progress.
function setPendingTool(
	messages: DisplayMessage[],
	progress: { name: string; chars: number },
): DisplayMessage[] {
	const idx = lastLiveTurnIndex(messages);
	if (idx >= 0) {
		return messages.map((m, i) =>
			i === idx && m.kind === "assistant"
				? { ...m, pendingTool: { name: progress.name, chars: progress.chars } }
				: m,
		);
	}
	return [
		...messages,
		{
			kind: "assistant",
			text: "",
			pendingTool: { name: progress.name, chars: progress.chars },
			createdAt: Date.now(),
			live: true,
		},
	];
}

function appendTurnTool(
	messages: DisplayMessage[],
	tc: { id: string; name: string; input: Record<string, unknown> },
	formatDiff: (name: string, input: unknown) => string | undefined = toolDiff,
): DisplayMessage[] {
	const toolData: TurnTool = {
		id: tc.id,
		name: tc.name,
		status: "running",
		preview: shorten(toolPreview(tc.name, tc.input)),
		diff: formatDiff(tc.name, tc.input) ?? toolDiff(tc.name, tc.input),
	};
	// A duplicate call id (a retried/re-emitted call) updates the existing tool
	// card instead of opening a second one.
	const existingIndex = messages.findIndex(
		(m) => m.kind === "tool" && m.id === tc.id,
	);
	if (existingIndex >= 0) {
		return messages.map((m, i) =>
			i === existingIndex && m.kind === "tool"
				? {
						...m,
						name: tc.name,
						preview: toolData.preview,
						diff: toolData.diff,
					}
				: m,
		);
	}
	// Tools render as standalone cards. A complete sentence stays above the
	// card and is sealed. An unfinished sentence moves below the card as the
	// only mutable tail row; this keeps both the tool visible and Static/Live
	// rendering correct while later chunks finish one coherent paragraph.
	const liveIdx = lastLiveTurnIndex(messages);
	if (liveIdx < 0) return [...messages, { ...toolData, kind: "tool" }];
	const live = messages[liveIdx];
	if (live.kind !== "assistant") {
		return [...messages, { ...toolData, kind: "tool" }];
	}
	const meaningful = Boolean(live.text || live.thinking || live.tools?.length);
	const withoutLive = messages.filter((_, i) => i !== liveIdx);
	if (!meaningful) {
		return [...withoutLive, { ...toolData, kind: "tool" }];
	}
	const cleared = { ...live, pendingTool: undefined, live: true };
	if (!sentenceIsComplete(live.text)) {
		return [
			...withoutLive,
			{ ...toolData, kind: "tool" },
			cleared,
		];
	}
	return [
		...messages.map((m, i) =>
			i === liveIdx && m.kind === "assistant"
				? { ...cleared, live: false }
				: m,
		),
		{ ...toolData, kind: "tool" },
	];
}

function updateTurnTool(
	messages: DisplayMessage[],
	toolCallId: string,
	content: string,
	isError: boolean,
): DisplayMessage[] {
	const display = forDisplayResult(content ?? "");
	const status: TurnTool["status"] = isError ? "error" : "ok";
	// Tools render as STANDALONE kind:"tool" cards (old flow). Update the card
	// with this id wherever it sits in the list.
	let touched = false;
	const rows = messages.map((m) => {
		if (m.kind !== "tool" || m.id !== toolCallId) return m;
		touched = true;
		return {
			...m,
			status,
			result: display.result,
			resultLineCount: display.resultLineCount,
		};
	});
	if (touched) return rows;
	return messages;
}

function closeLiveTurns(messages: DisplayMessage[]): DisplayMessage[] {
	return messages.map((m) =>
		m.kind === "assistant" && m.live ? { ...m, live: false } : m,
	);
}

/**
 * Return a NEW message list with `ev` applied. Text/thinking chunks and tool
 * calls are accumulated into the single live assistant turn (consolidated on
 * done/error); a tool_result updates the matching tool inside that turn.
 */
export function applyEngineEvent(
	messages: DisplayMessage[],
	ev: EngineEvent,
): DisplayMessage[] {
	switch (ev.type) {
		case "turn_started": {
			// Synchronous turn-start ping (engine emits BEFORE the provider call):
			// open a live assistant turn immediately and anchor its startedAt so the
			// spinner + live elapsed clock run during time-to-first-token instead of
			// dead air. If a live turn is already open (a continuation turn), just
			// refresh its anchor rather than opening a duplicate.
			const idx = lastLiveTurnIndex(messages);
			if (idx >= 0 && messages[idx].kind === "assistant") {
				return messages.map((m, i) =>
					i === idx && m.kind === "assistant" && ev.startedAt
						? { ...m, startedAt: ev.startedAt }
						: m,
				);
			}
			return [
				...messages,
				{
					kind: "assistant",
					text: "",
					createdAt: Date.now(),
					live: true,
					startedAt: ev.startedAt,
				},
			];
		}
		case "text": {
			if (!ev.content) return messages;
			return appendTurnText(messages, ev.content);
		}
		case "thinking": {
			if (!ev.content) return messages;
			return appendTurnThinking(messages, ev.content);
		}
		case "tool_call": {
			if (!ev.toolCall) return messages;
			return appendTurnTool(messages, ev.toolCall);
		}
		case "tool_progress": {
			if (!ev.toolProgress) return messages;
			return setPendingTool(messages, ev.toolProgress);
		}
		case "tool_output": {
			if (!ev.toolOutput) return messages;
			// Live partial output: append to the RUNNING tool card's bounded
			// preview buffer. The sealed tool_result later replaces it wholesale,
			// so this is purely a live-streaming affordance, never persisted.
			const { toolCallId, chunk } = ev.toolOutput;
			if (!chunk) return messages;
			return messages.map((m) => {
				if (m.kind !== "tool" || m.id !== toolCallId || m.status !== "running")
					return m;
				const next = (m.partialResult ?? "") + chunk;
				// Display cap: keep the TAIL of a chatty stream (errors usually
				// land last, and the sealed result is what the model actually sees).
				return {
					...m,
					partialResult:
						next.length > PARTIAL_OUTPUT_DISPLAY_CAP
							? next.slice(-PARTIAL_OUTPUT_DISPLAY_CAP)
							: next,
				};
			});
		}
		case "tool_result": {
			if (!ev.toolResult) return messages;
			const { toolCallId, content, isError } = ev.toolResult;
			return updateTurnTool(messages, toolCallId, content ?? "", !!isError);
		}
		case "activity": {
			// Narrated interstitial (dual-channel). The held model text is ONLY
			// ever rendered here as its own activity row, so the assistant body
			// below never duplicates it.
			const activity = ev.activity;
			if (!activity?.message) return messages;
			if (activity.id && messages.some(m => m.kind === "activity" && m.id === activity.id)) {
				return messages.map(m => m.kind === "activity" && m.id === activity.id
					? { ...m, text: activity.message } : m);
			}
			return [
				...messages,
				{
					kind: "activity",
					id: activity.id,
					text: activity.message,
					phase: activity.phase,
					importance: activity.importance ?? "quiet",
					createdAt: Date.now(),
				},
			];
		}
		case "steered": {
			// A message the user queued mid-turn, now folded into the conversation.
			// The live turn stays reachable (lastLiveTurnIndex skips steered
			// messages), so the model's continuation rejoins its paragraph instead
			// of starting a new one below the user's message.
			if (!ev.content) return messages;
			return [
				...messages,
				{
					kind: "user",
					text: ev.content,
					steered: true,
					createdAt: Date.now(),
				},
			];
		}
		case "error": {
			const closed = closeLiveTurns(messages);
			return [
				...closed,
				{ kind: "system", text: `error: ${ev.error ?? "unknown"}` },
			];
		}
		case "done": {
			const closed = closeLiveTurns(messages);
			if (!ev.completionMessage) return closed;
			return [
				...closed,
				{ kind: "system", text: ev.completionMessage },
			];
		}
		default:
			return messages;
	}
}

/**
 * Map a persisted session transcript into display messages, for resuming a prior
 * conversation in the TUI. Tool-only assistant turns (empty text) are dropped;
 * tool executions are reconstructed from their persisted tool_result records.
 */
export function persistedToDisplay(
	messages: ConversationMessage[],
	limit = Number.POSITIVE_INFINITY,
	formatDiff: (name: string, input: unknown) => string | undefined = toolDiff,
): DisplayMessage[] {
	const out: DisplayMessage[] = [];
	const finiteLimit = Number.isFinite(limit)
		? Math.max(0, Math.floor(limit))
		: Number.POSITIVE_INFINITY;
	// Tool calls and their results are normally adjacent but occupy separate
	// persisted records. Keep a 2x raw lookback so the visible result cards retain
	// their call previews without reconstructing an unbounded old transcript.
	const source =
		Number.isFinite(finiteLimit) && messages.length > finiteLimit * 2
			? messages.slice(-finiteLimit * 2)
			: messages;
	// Remember each call's input so a resumed tool card can show what it was called
	// with (the persisted tool_result only carries the result content + tool name).
	const toolInputs = new Map<string, { name: string; input: unknown }>();
	// O(1) lookup for standalone tool rows by toolCallId instead of O(N) scans.
	const toolRowIndices = new Map<string, number>();
	let liveAssistantIdx = -1;

	const closeLive = (): void => {
		if (liveAssistantIdx >= 0) {
			const row = out[liveAssistantIdx];
			if (row && row.kind === "assistant" && row.live) {
				row.live = false;
			}
			liveAssistantIdx = -1;
		}
	};

	const removeLiveRowAt = (idx: number): void => {
		if (idx === out.length - 1) {
			out.pop();
			return;
		}
		out.splice(idx, 1);
		for (const [id, rIdx] of toolRowIndices) {
			if (rIdx > idx) toolRowIndices.set(id, rIdx - 1);
		}
	};

	const appendText = (text: string, createdAt?: number): void => {
		if (liveAssistantIdx >= 0) {
			const row = out[liveAssistantIdx];
			if (row && row.kind === "assistant") {
				row.text = forDisplayStreamText(appendTail(row.text, text));
				return;
			}
		}
		out.push({
			kind: "assistant",
			text: forDisplayStreamText(text),
			createdAt: createdAt ?? Date.now(),
			live: true,
		});
		liveAssistantIdx = out.length - 1;
	};

	const appendThinking = (text: string, createdAt?: number): void => {
		if (liveAssistantIdx >= 0) {
			const row = out[liveAssistantIdx];
			if (row && row.kind === "assistant") {
				row.thinking = forDisplayStreamText(appendTail(row.thinking ?? "", text));
				return;
			}
		}
		out.push({
			kind: "assistant",
			text: "",
			thinking: forDisplayStreamText(text),
			createdAt: createdAt ?? Date.now(),
			live: true,
		});
		liveAssistantIdx = out.length - 1;
	};

	const appendTool = (tc: { id: string; name: string; input: Record<string, unknown> }): void => {
		const toolData: TurnTool = {
			id: tc.id,
			name: tc.name,
			status: "running",
			preview: shorten(toolPreview(tc.name, tc.input)),
			diff: formatDiff(tc.name, tc.input) ?? toolDiff(tc.name, tc.input),
		};
		const existingIndex = toolRowIndices.get(tc.id);
		if (existingIndex !== undefined) {
			const existing = out[existingIndex];
			if (existing && existing.kind === "tool") {
				existing.name = tc.name;
				existing.preview = toolData.preview;
				existing.diff = toolData.diff;
			}
			return;
		}
		if (liveAssistantIdx < 0) {
			out.push({ ...toolData, kind: "tool" });
			toolRowIndices.set(tc.id, out.length - 1);
			return;
		}
		const live = out[liveAssistantIdx];
		if (!live || live.kind !== "assistant") {
			out.push({ ...toolData, kind: "tool" });
			toolRowIndices.set(tc.id, out.length - 1);
			return;
		}
		const meaningful = Boolean(live.text || live.thinking || live.tools?.length);
		if (!meaningful) {
			removeLiveRowAt(liveAssistantIdx);
			liveAssistantIdx = -1;
			out.push({ ...toolData, kind: "tool" });
			toolRowIndices.set(tc.id, out.length - 1);
			return;
		}
		live.pendingTool = undefined;
		if (!sentenceIsComplete(live.text)) {
			live.live = true;
			if (liveAssistantIdx === out.length - 1) {
				out[liveAssistantIdx] = { ...toolData, kind: "tool" };
				toolRowIndices.set(tc.id, liveAssistantIdx);
				out.push(live);
				liveAssistantIdx = out.length - 1;
			} else {
				removeLiveRowAt(liveAssistantIdx);
				out.push({ ...toolData, kind: "tool" });
				toolRowIndices.set(tc.id, out.length - 1);
				out.push(live);
				liveAssistantIdx = out.length - 1;
			}
			return;
		}
		live.live = false;
		liveAssistantIdx = -1;
		out.push({ ...toolData, kind: "tool" });
		toolRowIndices.set(tc.id, out.length - 1);
	};

	for (const m of source) {
		const rawTimestamp = m.timestamp;
		const parsedTimestamp =
			typeof rawTimestamp === "number"
				? rawTimestamp
				: typeof rawTimestamp === "string"
					? Date.parse(rawTimestamp)
					: Number.NaN;
		const createdAt = Number.isFinite(parsedTimestamp) ? parsedTimestamp : undefined;
		if (m.type === "user") {
			closeLive();
			if (m.content)
				out.push({ kind: "user", text: userRequestText(m.content), createdAt });
		} else if (m.type === "assistant") {
			// Build ONE display turn per persisted assistant record: text +
			// thinking + toolCalls live on the same DisplayMessage (two-channel
			// consolidation), so tools never split the answer on resume either.
			// A later text-only assistant record (text → tool → text persisted
			// as two records around a tool_result) is merged into the open turn
			// if the paragraph was cut mid-sentence; otherwise it starts a new
			// assistant message, matching live rendering.
			// Thinking resumes glued to its turn: merged into the assistant's
			// `thinking` field alongside any text (no standalone kind:"thinking"
			// row), matching live rendering. An interleaved tool row between
			// persisted turns is a hard boundary, so a continuation only merges
			// into the tail when that row is itself an assistant.
			const text = m.content.trim() ? forDisplayStreamText(m.content) : "";
			const think = m.thinking
				? forDisplayStreamText(m.thinking)
				: undefined;
			if (think) appendThinking(think, createdAt);
			// First-class activity segments index the persisted content: narration
			// spans re-render as activity rows in their original position, and the
			// remaining answer spans as assistant text — so a resumed transcript
			// reproduces the live narration→action order and NEVER duplicates the
			// narration text in the answer body.
			const segments = (m.activity?.segments ?? [])
				.slice()
				.sort(
					(a, b) =>
						(a.start ?? Number.MAX_SAFE_INTEGER) -
						(b.start ?? Number.MAX_SAFE_INTEGER),
				);
			if (segments.length > 0 && m.content.trim()) {
				const raw = m.content;
				let cursor = 0;
				let answer = "";
				for (const seg of segments) {
					const firstClassNarration =
						typeof seg.text === "string" && seg.text.trim()
							? seg.text.trim()
							: undefined;
					let start: number;
					let end: number;
					// Prefer locating the first-class narration text inside the
					// persisted body so a redacted/merged body cannot desync the
					// split. When the text cannot be located (older body, or the
					// span was rewritten), fall back to the legacy offsets; only
					// skip the segment when neither locates a span.
					const foundAt =
						firstClassNarration !== undefined
							? raw.indexOf(firstClassNarration, cursor)
							: -1;
					if (firstClassNarration !== undefined && foundAt >= 0) {
						start = foundAt;
						end = foundAt + firstClassNarration.length;
					} else if (
						typeof seg.start === "number" &&
						typeof seg.end === "number"
					) {
						start = Math.max(cursor, Math.min(seg.start, raw.length));
						end = Math.max(start, Math.min(seg.end, raw.length));
					} else {
						continue;
					}
					const before = raw.slice(cursor, start);
					if (before.trim()) answer += before;
					const narration = raw.slice(start, end).trim();
					if (narration) {
						if (answer.trim()) {
							appendText(forDisplayStreamText(answer), createdAt);
							answer = "";
						}
						out.push({
							kind: "activity",
							text: forDisplayStreamText(narration),
							...(seg.phase ? { phase: seg.phase } : {}),
							importance: seg.importance ?? "quiet",
							createdAt,
						});
					}
					cursor = end;
				}
				const tail = raw.slice(cursor);
				if (tail.trim()) answer += tail;
				if (answer.trim()) {
					appendText(forDisplayStreamText(answer), createdAt);
				}
			} else if (text) {
				appendText(text, createdAt);
			}
			if (m.toolCalls?.length) {
				// Each call becomes its own standalone tool row (tool-card flow),
				// so a resumed transcript interleaves text ↔ tool rows the same way
				// live rendering does. The call input is remembered so the matching
				// tool_result can rebuild the card preview.
				for (const tc of m.toolCalls) {
					toolInputs.set(tc.id, { name: tc.name, input: tc.input });
					appendTool(tc);
				}
			}
		} else if (m.type === "tool_result") {
			const display = forDisplayResult(m.content ?? "");
			const status: TurnTool["status"] = m.isError ? "error" : "ok";
			// Update the standalone tool row this call produced (searched over all
			// emitted rows, not just the tail, so a result can land after later
			// text). Falls back to the open assistant's inline tools (legacy
			// transcripts) then to a fresh standalone row.
			const ti = toolInputs.get(m.toolCallId);
			const rowIdx = toolRowIndices.get(m.toolCallId);
			const row = rowIdx !== undefined ? out[rowIdx] : null;
			if (row && row.kind === "tool") {
				row.status = status;
				row.result = display.result;
				row.resultLineCount = display.resultLineCount;
			} else {
				const last = out[out.length - 1];
				const idx =
					last && last.kind === "assistant" && last.tools
						? last.tools.findIndex((t) => t.id === m.toolCallId)
						: -1;
				if (idx >= 0 && last && last.kind === "assistant") {
					last.tools = last.tools!.map((t, i) =>
						i === idx
							? {
									...t,
									status,
									result: display.result,
									resultLineCount: display.resultLineCount,
								}
							: t,
					);
				} else {
					out.push({
						kind: "tool",
						id: m.toolCallId,
						name: m.toolName,
						status,
						preview: ti ? shorten(toolPreview(ti.name, ti.input)) : "",
						diff: ti ? (formatDiff(ti.name, ti.input) ?? toolDiff(ti.name, ti.input)) : undefined,
						result: display.result,
						resultLineCount: display.resultLineCount,
					});
					toolRowIndices.set(m.toolCallId, out.length - 1);
				}
			}
		} else if (m.type === "system") {
			if (m.content) out.push({ kind: "system", text: m.content, createdAt });
		}
	}
	closeLive();
	return Number.isFinite(finiteLimit) && out.length > finiteLimit
		? out.slice(-finiteLimit)
		: out;
}
