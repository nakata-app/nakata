// Pure review-state reducer: per-file diff review decisions. State is a Map
// of path -> { path, before, after, status } where status is one of
// "pending" | "accepted" | "rejected". Reducers never mutate; they return a
// new Map (or the same reference when nothing changed).
//
// before/after are captured by the DOM layer (before = content read from disk
// when the tool_call first arrived, after = content read when the run
// finished). Decision handlers here only flip status; persisting accept/reject
// to disk is the caller's job so a rejected file actually gets its before
// content written back.

export function createReviewState() {
	return new Map();
}

/** Record the pre-edit content for a file. First write wins — a file edited
 *  twice in one run keeps the earliest snapshot as its "before". */
export function reviewBefore(state, path, content) {
	const existing = state.get(path);
	if (existing && existing.before !== null) return state;
	const next = new Map(state);
	next.set(path, {
		path,
		before: content,
		after: existing ? existing.after : null,
		status: existing ? existing.status : "pending",
	});
	return next;
}

/** Record the post-run content for a file. */
export function reviewAfter(state, path, content) {
	const existing = state.get(path) ?? {
		path,
		before: null,
		after: null,
		status: "pending",
	};
	const next = new Map(state);
	next.set(path, { ...existing, after: content });
	return next;
}

/** Accept a change: status -> "accepted". Returns the same Map when the file
 *  is unknown. */
export function reviewAccept(state, path) {
	return decide(state, path, "accepted");
}

/** Reject a change: status -> "rejected". */
export function reviewReject(state, path) {
	return decide(state, path, "rejected");
}

/** Undo a decision: back to "pending". */
export function reviewUndo(state, path) {
	return decide(state, path, "pending");
}

function decide(state, path, status) {
	const existing = state.get(path);
	if (!existing) return state;
	const next = new Map(state);
	next.set(path, { ...existing, status });
	return next;
}

/** A file is reviewable when both snapshots exist and they differ. */
export function reviewable(state, path) {
	const entry = state.get(path);
	if (!entry || entry.before === null || entry.after === null) return false;
	return entry.before !== entry.after;
}

/** Drop a file from the review set entirely (e.g. on thread reset). */
export function reviewClear(state) {
	return state.size === 0 ? state : new Map();
}
