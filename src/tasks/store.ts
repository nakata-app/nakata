// Svelka in-process tasks, isolated by working directory and conversation.
// Reset per process (no disk persistence). Thread-safe for single-threaded
// Bun/Node since JS is single-threaded; no async needed.

export type TaskStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Task {
	id: string;
	subject: string;
	description?: string;
	status: TaskStatus;
	owner?: string;
	blockedBy?: string[];
	comments?: string[];
}

// An omitted scope preserves the legacy standalone API; runtimes pass a session.
export interface TaskScope { cwd: string; sessionId?: string }
const stores = new Map<string, Map<string, Task>>();
function scopeKey(scope?: TaskScope): string {
	return JSON.stringify([scope?.cwd ?? "", scope?.sessionId ?? ""]);
}
function taskStore(scope?: TaskScope): Map<string, Task> {
	const key = scopeKey(scope);
	let store = stores.get(key);
	if (!store) { store = new Map(); stores.set(key, store); }
	return store;
}
const copyTask = (task: Task): Task => ({ ...task,
	...(task.blockedBy && { blockedBy: [...task.blockedBy] }),
	...(task.comments && { comments: [...task.comments] }),
});

/** Compaction continues the same work in a new transcript; /clear does not. */
export function copySessionTasks(from: TaskScope, to: TaskScope): void {
	stores.set(scopeKey(to), new Map(listTasks(from).map(task => [task.id, copyTask(task)])));
}

/** Create a new task and return the stored copy. */
export function createTask(
	fields: Pick<Task, "subject"> &
		Partial<Omit<Task, "id" | "subject" | "status">> & { status?: TaskStatus },
	scope?: TaskScope,
): Task {
	const id = crypto.randomUUID();
	const task: Task = {
		id,
		subject: fields.subject,
		status: fields.status ?? "pending",
		...(fields.description !== undefined && { description: fields.description }),
		...(fields.owner !== undefined && { owner: fields.owner }),
		...(fields.blockedBy !== undefined && { blockedBy: [...fields.blockedBy] }),
		...(fields.comments !== undefined && { comments: [...fields.comments] }),
	};
	taskStore(scope).set(id, task);
	return copyTask(task);
}

/** Return an independent task snapshot, or undefined if not found. */
export function getTask(id: string, scope?: TaskScope): Task | undefined {
	const t = taskStore(scope).get(id);
	return t ? copyTask(t) : undefined;
}

/** Return independent task snapshots in insertion order. */
export function listTasks(scope?: TaskScope): Task[] {
	return Array.from(taskStore(scope).values()).map(copyTask);
}

/**
 * Apply a patch to an existing task.
 * For `blockedBy` and `comments`, pass the full desired array (replace semantics).
 * Returns updated copy, or undefined if task not found.
 */
export function updateTask(
	id: string,
	patch: Partial<Omit<Task, "id">>,
	scope?: TaskScope,
): Task | undefined {
	const store = taskStore(scope);
	const existing = store.get(id);
	if (!existing) return undefined;

	const updated: Task = {
		...existing,
		...patch,
		// Preserve array identity for optional arrays if patch omits them.
		...(patch.blockedBy !== undefined && {
			blockedBy: [...patch.blockedBy],
		}),
		...(patch.comments !== undefined && {
			comments: [...patch.comments],
		}),
		id, // id is immutable
	};
	store.set(id, updated);
	return copyTask(updated);
}

/**
 * Mark a task as cancelled (or remove it).
 * Strategy: set status to "cancelled" so history is preserved.
 * Returns true if the task existed, false otherwise.
 */
export function stopTask(id: string, scope?: TaskScope): boolean {
	const store = taskStore(scope);
	const existing = store.get(id);
	if (!existing) return false;
	existing.status = "cancelled";
	store.set(id, existing);
	return true;
}
