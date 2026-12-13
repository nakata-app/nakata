import { expect, test } from "bun:test";
import {
	activateThread,
	addThread,
	clearQueue,
	createThreads,
	dequeuePrompt,
	enqueuePrompt,
	nextThreadId,
	queueOf,
	removeQueuedPrompt,
	removeThread,
	updateThread,
} from "./threads.js";

const tab = (id, over = {}) => ({
	id,
	title: "Untitled thread",
	sessionId: null,
	state: { status: "idle", messages: [] },
	artifacts: [],
	artifactLinks: [],
	review: {},
	streamed: false,
	...over,
});

test("createThreads starts empty with no active tab", () => {
	const threads = createThreads();
	expect(threads.tabs).toEqual([]);
	expect(threads.activeId).toBeNull();
	expect(threads.seq).toBe(0);
});

test("nextThreadId increments monotonically and never reuses ids", () => {
	let threads = createThreads();
	const first = nextThreadId(threads);
	threads = first.threads;
	const second = nextThreadId(threads);
	expect(first.id).toBe("thread-1");
	expect(second.id).toBe("thread-2");
	expect(first.threads.seq).toBe(1);
	expect(second.threads.seq).toBe(2);
});

test("addThread appends and activates the new tab", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));

	expect(threads.tabs.map((t) => t.id)).toEqual(["thread-1", "thread-2"]);
	expect(threads.activeId).toBe("thread-2");
});

test("activateThread switches the active tab", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));
	threads = activateThread(threads, "thread-1");

	expect(threads.activeId).toBe("thread-1");
	// Unknown ids are ignored.
	expect(activateThread(threads, "nope").activeId).toBe("thread-1");
});

test("removeThread prefers the left neighbor when the active tab closes", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));
	threads = addThread(threads, tab("thread-3"));
	// Close the active (last) tab: thread-2 takes over.
	threads = removeThread(threads, "thread-3");
	expect(threads.tabs.map((t) => t.id)).toEqual(["thread-1", "thread-2"]);
	expect(threads.activeId).toBe("thread-2");
	// Close a non-active tab: active stays.
	threads = removeThread(threads, "thread-1");
	expect(threads.activeId).toBe("thread-2");
	// Closing the last tab leaves nothing active.
	threads = removeThread(threads, "thread-2");
	expect(threads.tabs).toEqual([]);
	expect(threads.activeId).toBeNull();
	// Unknown ids are ignored.
	expect(removeThread(threads, "nope")).toBe(threads);
});

test("updateThread patches only the targeted tab", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));
	threads = updateThread(threads, "thread-1", { title: "Renamed" });

	expect(threads.tabs[0].title).toBe("Renamed");
	expect(threads.tabs[1].title).toBe("Untitled thread");
	expect(threads.activeId).toBe("thread-2");
});

test("queueOf defaults to an empty array for unknown tabs", () => {
	const threads = addThread(createThreads(), tab("thread-1"));
	expect(queueOf(threads, "thread-1")).toEqual([]);
	expect(queueOf(threads, "nope")).toEqual([]);
});

test("enqueuePrompt appends in order and only touches the target tab", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));
	threads = enqueuePrompt(threads, "thread-1", "first");
	threads = enqueuePrompt(threads, "thread-1", "second");

	expect(queueOf(threads, "thread-1")).toEqual(["first", "second"]);
	expect(queueOf(threads, "thread-2")).toEqual([]);
	expect(threads.tabs[0].queue).toEqual(["first", "second"]);
});

test("dequeuePrompt shifts the oldest prompt (FIFO)", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = enqueuePrompt(threads, "thread-1", "first");
	threads = enqueuePrompt(threads, "thread-1", "second");

	let result = dequeuePrompt(threads, "thread-1");
	threads = result.threads;
	expect(result.prompt).toBe("first");
	expect(queueOf(threads, "thread-1")).toEqual(["second"]);

	result = dequeuePrompt(threads, "thread-1");
	threads = result.threads;
	expect(result.prompt).toBe("second");
	expect(queueOf(threads, "thread-1")).toEqual([]);

	// Empty queue: no-op, null prompt.
	result = dequeuePrompt(threads, "thread-1");
	expect(result.prompt).toBeNull();
	expect(result.threads).toBe(threads);
});

test("dequeuePrompt never touches another tab's queue", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = addThread(threads, tab("thread-2"));
	threads = enqueuePrompt(threads, "thread-2", "for-two");

	const result = dequeuePrompt(threads, "thread-1");
	expect(result.prompt).toBeNull();
	expect(queueOf(result.threads, "thread-2")).toEqual(["for-two"]);
});

test("clearQueue drops every pending prompt and is a no-op when empty", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = enqueuePrompt(threads, "thread-1", "a");
	threads = enqueuePrompt(threads, "thread-1", "b");
	threads = clearQueue(threads, "thread-1");
	expect(queueOf(threads, "thread-1")).toEqual([]);

	const empty = clearQueue(threads, "thread-1");
	expect(empty).toBe(threads);
});

test("removeQueuedPrompt drops only the oldest trimmed match", () => {
	let threads = addThread(createThreads(), tab("thread-1"));
	threads = enqueuePrompt(threads, "thread-1", "  fix footer ");
	threads = enqueuePrompt(threads, "thread-1", "other");
	threads = enqueuePrompt(threads, "thread-1", "fix footer");
	threads = removeQueuedPrompt(threads, "thread-1", "fix footer");
	expect(queueOf(threads, "thread-1")).toEqual(["other", "fix footer"]);
	expect(removeQueuedPrompt(threads, "thread-1", "missing")).toBe(threads);
});
