import { expect, test } from "bun:test";
import { writeTurnMemory } from "./mnemonics-writeback.ts";
import { recordMemoryFeedback } from "./mnemonics-feedback.ts";

test("shutdown drains detached ingest and feedback before returning", async () => {
	const pending = await import("./pending.ts").catch(() => null);
	expect(pending?.flushPendingMemory).toBeFunction();
	if (!pending) return;
	const previousWriteback = process.env.SVELKA_MEMORY_WRITEBACK;
	const previousFeedback = process.env.SVELKA_MEMORY_FEEDBACK;
	delete process.env.SVELKA_MEMORY_WRITEBACK;
	delete process.env.SVELKA_MEMORY_FEEDBACK;
	try {
		const completed: string[] = [];
		const fetchImpl = async (input: string | URL | Request) => {
			await Bun.sleep(25);
			completed.push(String(input));
			return new Response("{}");
		};
		void writeTurnMemory({ userText: "inspect", assistantText: "found cleanup",
			cwd: "/fixture", sessionId: "fixture", url: "http://fixture", fetchImpl });
		void recordMemoryFeedback({ ids: [1], success: false, url: "http://fixture", fetchImpl });
		expect(await pending.flushPendingMemory(500)).toBe(true);
		expect(completed.sort()).toEqual(["http://fixture/feedback", "http://fixture/ingest"]);
	} finally {
		if (previousWriteback === undefined) delete process.env.SVELKA_MEMORY_WRITEBACK;
		else process.env.SVELKA_MEMORY_WRITEBACK = previousWriteback;
		if (previousFeedback === undefined) delete process.env.SVELKA_MEMORY_FEEDBACK;
		else process.env.SVELKA_MEMORY_FEEDBACK = previousFeedback;
	}
});

test("shutdown remains bounded for stuck operations and absorbs rejected work", async () => {
	const pending = await import("./pending.ts").catch(() => null);
	expect(pending?.flushPendingMemory).toBeFunction();
	if (!pending) return;
	let finish!: () => void;
	void pending.trackMemoryOperation(new Promise<void>(resolve => { finish = resolve; }));
	const start = performance.now();
	expect(await pending.flushPendingMemory(10)).toBe(false);
	expect(performance.now() - start).toBeLessThan(500);
	finish();
	void pending.trackMemoryOperation(Promise.reject(new Error("fixture failure"))).catch(() => {});
	expect(await pending.flushPendingMemory(100)).toBe(true);
});
