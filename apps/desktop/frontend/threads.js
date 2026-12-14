// Pure thread-tab state (M9): multiple open conversations, exactly one
// active. Each tab owns its run state, artifacts, links, review, session id
// and title. The app keeps the ACTIVE tab's data in its globals and swaps
// them on switch; this module only manages the tab list shape. No DOM, no
// I/O — testable.

export function createThreads() {
	return {
		tabs: [], // { id, title, sessionId, state, artifacts, artifactLinks, review, streamed, worktreePath?, worktreeBranch? }
		activeId: null,
		seq: 0,
	};
}

/** Allocate the next stable thread id (monotonic, never reused). */
export function nextThreadId(threads) {
	const seq = threads.seq + 1;
	return { threads: { ...threads, seq }, id: `thread-${seq}` };
}

/** Append a tab and make it active. */
export function addThread(threads, tab) {
	return {
		...threads,
		tabs: [...threads.tabs, tab],
		activeId: tab.id,
	};
}

/** Activate a tab by id; unknown ids leave the state untouched. */
export function activateThread(threads, id) {
	if (!threads.tabs.some((tab) => tab.id === id)) return threads;
	return { ...threads, activeId: id };
}

/**
 * Remove a tab. When the active tab is removed, the neighbor to its left
 * becomes active (mirroring editor-tab behavior), falling back to the right
 * or to no active tab — callers must never leave zero tabs.
 */
export function removeThread(threads, id) {
	const index = threads.tabs.findIndex((tab) => tab.id === id);
	if (index === -1) return threads;
	const tabs = threads.tabs.filter((tab) => tab.id !== id);
	let activeId = threads.activeId;
	if (activeId === id) {
		const next = tabs[Math.max(0, index - 1)] ?? tabs[0] ?? null;
		activeId = next ? next.id : null;
	}
	return { ...threads, tabs, activeId };
}

/** Patch one tab's fields (shallow merge). */
export function updateThread(threads, id, patch) {
	return {
		...threads,
		tabs: threads.tabs.map((tab) =>
			tab.id === id ? { ...tab, ...patch } : tab,
		),
	};
}

// ---- Per-thread composer queue (M10) ---------------------------------------

/** Read a tab's pending prompt queue (never undefined). */
export function queueOf(threads, id) {
	const tab = threads.tabs.find((t) => t.id === id);
	return tab?.queue ?? [];
}

/** Append a prompt to a tab's queue (order preserved). */
export function enqueuePrompt(threads, id, prompt) {
	return updateThread(threads, id, {
		queue: [...queueOf(threads, id), prompt],
	});
}

/**
 * Shift the tab's oldest queued prompt. Returns the new threads plus the
 * prompt (or null when the queue is empty).
 */
export function dequeuePrompt(threads, id) {
	const queue = queueOf(threads, id);
	if (queue.length === 0) return { threads, prompt: null };
	return {
		threads: updateThread(threads, id, { queue: queue.slice(1) }),
		prompt: queue[0],
	};
}

/**
 * Remove the oldest queued prompt whose text matches `content` (compared
 * trimmed: the CLI trims a steered message before echoing it). Used when the
 * live run absorbed a message typed mid-run, so it must not fire again as a
 * new run. Returns the threads unchanged when nothing matches.
 */
export function removeQueuedPrompt(threads, id, content) {
	const target = String(content ?? "").trim();
	const queue = queueOf(threads, id);
	const index = queue.findIndex(
		(entry) => String(typeof entry === "string" ? entry : (entry?.prompt ?? "")).trim() === target,
	);
	if (index === -1) return threads;
	return updateThread(threads, id, {
		queue: [...queue.slice(0, index), ...queue.slice(index + 1)],
	});
}

/** Drop every pending prompt for a tab. */
export function clearQueue(threads, id) {
	if (queueOf(threads, id).length === 0) return threads;
	return updateThread(threads, id, { queue: [] });
}
