// todo-write.ts, Svelka TodoWrite tool
//
// Ported from svelka src/tools/todo-write.ts + TodoWriteTool/TodoWriteTool.ts.
// Strips all the coupling (zod, ToolExecutionContext, todoStore on context,
// buildTool factory). Uses plain JS validation against a module-singleton store.
//
// Behavior (faithful to reference + task spec):
//   • input: { todos: TodoItem[] }, the FULL updated list (replaces previous).
//   • each item: { content, status, activeForm?, id? }
//   • at most ONE in_progress is a soft rule: accepted with a note in the result.
//   • when every todo is completed, the persisted list is cleared (allDone → []),
//     but the submitted list is still echoed so the model sees its final checklist.
//   • top-level is strict: unknown sibling keys to `todos` return isError.
//   • per-item unknown keys are stripped (not rejected).
//   • confirmation text is verbatim from the reference (no trailing period).

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ── Types ─────────────────────────────────────────────────────────────────────

type TodoStatus = "pending" | "in_progress" | "completed";

interface TodoItem {
	content: string;
	status: TodoStatus;
	activeForm?: string;
	id?: string;
}

// ── Module-singleton session store ────────────────────────────────────────────
// Exported so callers can read or reset the list (e.g. TodoRead, tests).

let _todos: TodoItem[] = [];

export function getTodos(): readonly TodoItem[] {
	return _todos;
}

export function setTodos(todos: TodoItem[]): void {
	_todos = todos;
}

/**
 * Render the current plan for per-turn injection. Returns undefined when there
 * is nothing worth showing (empty, or every task already completed), so the
 * engine injects it only while a plan is actually in flight. Not persisted to
 * history: the engine attaches this to each provider turn so the live plan
 * replaces the previous one instead of accumulating stale copies.
 */
export function renderPlanForTurn(): string | undefined {
	if (_todos.length === 0 || _todos.every((t) => t.status === "completed")) return undefined;
	const mark = (s: TodoStatus) => (s === "completed" ? "x" : s === "in_progress" ? "~" : " ");
	const lines = _todos.map((t, i) => `${i + 1}. [${mark(t.status)}] ${t.content}`);
	return `Current plan (keep exactly one task in_progress; update it with TodoWrite as the work changes). Do NOT end your turn or report the task done while any item is still pending or in_progress — keep working through them. Only stop early if an item is genuinely blocked, and then say which one and why:\n${lines.join("\n")}`;
}

/**
 * Clear the list ONLY when every task is completed. Called at the start of a new
 * user turn so a finished checklist shows its final "N/N done" state for the
 * whole turn it completed on, then disappears before the next unrelated task —
 * instead of the old behavior that wiped it the instant the last box was ticked
 * (so the user never saw the satisfying full completion). No-op otherwise.
 */
export function clearTodosIfAllDone(): void {
	if (_todos.length > 0 && _todos.every((t) => t.status === "completed")) {
		_todos = [];
	}
}

// ── Validation helpers ────────────────────────────────────────────────────────

const VALID_STATUSES = new Set<string>(["pending", "in_progress", "completed"]);

/** Validate and strip-unknown-keys a single raw todo item. Returns the clean item or an error string. */
function parseItem(
	raw: unknown,
	index: number,
): { ok: true; item: TodoItem } | { ok: false; error: string } {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `todos[${index}]: must be an object` };
	}
	const r = raw as Record<string, unknown>;

	const content = r["content"];
	if (typeof content !== "string" || content.length === 0) {
		return {
			ok: false,
			error: `todos[${index}].content: must be a non-empty string`,
		};
	}

	const status = r["status"];
	if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
		return {
			ok: false,
			error: `todos[${index}].status: must be "pending", "in_progress", or "completed"`,
		};
	}

	// activeForm: optional, but if provided must be non-empty string.
	const activeFormRaw = r["activeForm"];
	if (
		activeFormRaw !== undefined &&
		(typeof activeFormRaw !== "string" || activeFormRaw.length === 0)
	) {
		return {
			ok: false,
			error: `todos[${index}].activeForm: if provided, must be a non-empty string`,
		};
	}

	// id: optional, strip non-string values silently (reference behavior: strip unknowns).
	const idRaw = r["id"];
	const id: string | undefined =
		typeof idRaw === "string" ? idRaw : undefined;

	// Strip unknown keys, only keep the known fields.
	const item: TodoItem = {
		content,
		status: status as TodoStatus,
		...(typeof activeFormRaw === "string" ? { activeForm: activeFormRaw } : {}),
		...(id !== undefined ? { id } : {}),
	};

	return { ok: true, item };
}

// ── Render ────────────────────────────────────────────────────────────────────

const BOX: Record<TodoStatus, string> = {
	pending: "[ ]",
	in_progress: "[~]",
	completed: "[x]",
};

function renderTodos(todos: readonly TodoItem[]): string {
	if (todos.length === 0) return "(todo list is empty)";
	return todos
		.map((t) => {
			// While in_progress, show the activeForm phrasing if available.
			const label =
				t.status === "in_progress" && t.activeForm ? t.activeForm : t.content;
			return `${BOX[t.status]} ${label}`;
		})
		.join("\n");
}

// ── Verbatim confirmation string (from reference TodoWriteTool.ts:105) ────────
// Note: NO trailing period after "applicable", this is intentional and matches
// the reference exactly.

const CONFIRMATION =
	"Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable";

// ── Execute ───────────────────────────────────────────────────────────────────

async function executeTodoWrite(
	input: Record<string, unknown>,
	_ctx: ToolContext,
): Promise<ToolResultData> {
	// ── Strict top-level: reject unknown sibling keys ────────────────────────
	const knownTopKeys = new Set(["todos"]);
	for (const key of Object.keys(input)) {
		if (!knownTopKeys.has(key)) {
			return {
				content: `Input validation error: unknown top-level key "${key}". Only "todos" is accepted.`,
				isError: true,
			};
		}
	}

	// ── Validate todos array ─────────────────────────────────────────────────
	const rawTodos = input["todos"];
	if (!Array.isArray(rawTodos)) {
		return {
			content: "Input validation error: todos must be an array.",
			isError: true,
		};
	}

	const items: TodoItem[] = [];
	for (let i = 0; i < rawTodos.length; i++) {
		const result = parseItem(rawTodos[i], i);
		if (!result.ok) {
			return {
				content: `Input validation error: ${result.error}`,
				isError: true,
			};
		}
		items.push(result.item);
	}

	// ── Soft rule: at most one in_progress ───────────────────────────────────
	const inProgressCount = items.filter((t) => t.status === "in_progress").length;
	const multipleInProgress = inProgressCount > 1;

	// Persist the submitted list AS-IS. Previously a fully-completed list was
	// wiped here immediately (allDone -> []), so the footer never showed "N/N
	// todos" — it jumped from a partial count to nothing and a stale earlier
	// snapshot (e.g. 1/4) could linger. Now a done list stays visible as N/N for
	// the rest of the turn; clearTodosIfAllDone() clears it at the start of the
	// next user turn (called from the TUI entry).
	const allDone =
		items.length > 0 && items.every((t) => t.status === "completed");
	_todos = items;

	// ── Build result ─────────────────────────────────────────────────────────
	// Counts summary.
	const pending = items.filter((t) => t.status === "pending").length;
	const inProgress = items.filter((t) => t.status === "in_progress").length;
	const completed = items.filter((t) => t.status === "completed").length;
	const countLine =
		items.length === 0
			? "0 todos."
			: `${items.length} todo${items.length !== 1 ? "s" : ""}: ${pending} pending, ${inProgress} in_progress, ${completed} completed.`;

	let body = `${CONFIRMATION}\n\n${countLine}\n\n${renderTodos(items)}`;

	if (multipleInProgress) {
		body +=
			"\n\n⚠ Note: multiple tasks are in_progress simultaneously. Keep at most one in_progress at a time.";
	}

	if (allDone) {
		body += "\n\n(All tasks completed.)";
	}

	return { content: body };
}

// ── Tool export ───────────────────────────────────────────────────────────────

export const todoWriteTool: Tool = {
	name: "TodoWrite",
	description:
		"Create and manage a structured task list for the current session. Call " +
		"with the FULL updated list each time (it replaces the previous list). " +
		"Each todo has a content string, a status (pending|in_progress|completed), " +
		"an optional activeForm (present-continuous phrasing shown while in_progress), " +
		"and an optional id. Use it to plan and track multi-step work; keep exactly " +
		"one task in_progress at a time. IMPORTANT: update the list live, one task " +
		"at a time — flip a task to in_progress the moment you start it and to " +
		"completed the moment you finish it, re-sending the full list on every " +
		"transition. Never defer all checkmarks until the whole plan is done; the " +
		"checkboxes are live UI that must tick as you go.",
	inputSchema: {
		type: "object",
		properties: {
			todos: {
				type: "array",
				description: "The updated todo list (replaces the current list entirely).",
				items: {
					type: "object",
					properties: {
						content: {
							type: "string",
							description: "The task description (non-empty).",
						},
						status: {
							type: "string",
							enum: ["pending", "in_progress", "completed"],
							description: "Current status of the task.",
						},
						activeForm: {
							type: "string",
							description:
								"Present-continuous phrasing (e.g. 'Writing tests'). " +
								"Shown while the task is in_progress. Optional.",
						},
						id: {
							type: "string",
							description: "Optional stable identifier for the task.",
						},
					},
					required: ["content", "status"],
					additionalProperties: false,
				},
			},
		},
		required: ["todos"],
		additionalProperties: false,
	},
	concurrencySafe: true,
	readOnly: false,
	execute: executeTodoWrite,
};
