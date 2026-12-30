import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBotSendTool } from "../tools/bot-send.ts";
import { saveBot, type Bot } from "./bot.ts";
import { boardContext, compactBoard, markDelivered, MAX_HOPS, postMessage, postReply, queuedTasks, readBoard, setStatus, shouldCompactBoard } from "./board.ts";

const bot = (name: string, overrides: Partial<Bot> = {}): Bot => ({ name, role: "r", rules: { do: [], ask: [], never: [] }, ...overrides });

test("the board folds posts and status changes; replies and notes are context, not triggers", () => {
	const home = mkdtempSync(join(tmpdir(), "board-"));
	const task = postMessage({ from: "a", to: "b", kind: "task", text: "summarize", hops: 1 }, home);
	expect(task.status).toBe("queued");
	setStatus(task.id, "running", "20261030-030000-abcd", home);
	expect(readBoard(home)[0]).toMatchObject({ status: "running", runId: "20261030-030000-abcd" });
	postMessage({ from: "b", to: "a", kind: "reply", text: "here it is", replyTo: task.id, hops: 1 }, home);
	postMessage({ from: "c", to: "all", kind: "note", text: "deploy freeze today", hops: 0 }, home);
	const context = boardContext("a", home);
	expect(context).toContain("here it is");
	expect(context).toContain("deploy freeze today");
	expect(context).not.toContain("summarize"); // tasks run, they are not context
	markDelivered("a", home, new Date(Date.now() + 1000).toISOString());
	expect(boardContext("a", home)).toBe("");
	expect(queuedTasks(home, 0)).toEqual([]); // running, not queued
});

const env = { name: process.env.NAKATA_BOT_NAME, hops: process.env.NAKATA_BOT_HOPS };
afterEach(() => {
	for (const [key, value] of [["NAKATA_BOT_NAME", env.name], ["NAKATA_BOT_HOPS", env.hops]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("BotSend only reaches bots on the sender's talksTo list, and chains stop at MAX_HOPS", async () => {
	const home = mkdtempSync(join(tmpdir(), "botsend-"));
	saveBot(bot("a", { talksTo: ["b"] }), home);
	saveBot(bot("b"), home);
	saveBot(bot("c"), home);
	const tool = makeBotSendTool(() => home);
	const run = (input: Record<string, unknown>) => tool.execute(input, {} as never);
	delete process.env.NAKATA_BOT_NAME;
	expect((await run({ to: "b", text: "x" })).isError).toBe(true);
	process.env.NAKATA_BOT_NAME = "a";
	expect((await run({ to: "c", text: "x" })).content).toContain("may not message c");
	process.env.NAKATA_BOT_HOPS = String(MAX_HOPS);
	expect((await run({ to: "b", text: "x" })).content).toContain("deep");
	const note = await run({ to: "b", text: "fyi", kind: "note" });
	expect(note.isError).toBeUndefined();
	expect(readBoard(home).map((m) => [m.from, m.to, m.kind, m.hops])).toEqual([["a", "b", "note", MAX_HOPS + 1]]);
});

test("a long board is compacted to its newest messages, queued tasks kept", () => {
	const home = mkdtempSync(join(tmpdir(), "board-compact-"));
	const old = postMessage({ from: "a", to: "b", kind: "task", text: "still waiting", hops: 1 }, home);
	for (let i = 0; i < 25; i++) postMessage({ from: "a", to: "b", kind: "note", text: `n${i}`, hops: 0 }, home);
	expect(compactBoard(home, 20)).toBe(0); // 26 lines: not past twice the cap yet
	for (let i = 25; i < 45; i++) postMessage({ from: "a", to: "b", kind: "note", text: `n${i}`, hops: 0 }, home);
	expect(compactBoard(home, 20)).toBe(25);
	const left = readBoard(home);
	expect(left.length).toBe(21);
	expect(left[0]!.id).toBe(old.id);
	expect(left.at(-1)!.text).toBe("n44");
});

test("incremental board cache handles external appends, torn last lines, truncation and immutability", () => {
	const home = mkdtempSync(join(tmpdir(), "board-inc-"));
	const path = join(home, ".nakata", "bots", "board.jsonl");
	const m1 = postMessage({ from: "a", to: "b", kind: "task", text: "first", hops: 0 }, home);
	const firstRead = readBoard(home);
	expect(firstRead.length).toBe(1);
	// Mutating returned object must never corrupt the internal cache.
	firstRead[0]!.text = "mutated";
	expect(readBoard(home)[0]!.text).toBe("first");

	// External process appends a crash-torn partial line (no newline yet).
	const m2Line = JSON.stringify({
		op: "post",
		message: { id: "m-torn", from: "b", to: "a", kind: "note", text: "recovered after tear", at: new Date().toISOString(), hops: 0 },
	});
	const split = Math.floor(m2Line.length / 2);
	appendFileSync(path, m2Line.slice(0, split));
	expect(readBoard(home).map((m) => m.id)).toEqual([m1.id]);

	// External process finishes writing the torn line + newline, plus a status update.
	appendFileSync(path, `${m2Line.slice(split)}\n${JSON.stringify({ op: "status", id: m1.id, status: "done", runId: "r1", at: new Date().toISOString() })}\n`);
	const afterComplete = readBoard(home);
	expect(afterComplete.map((m) => [m.id, m.status])).toEqual([
		[m1.id, "done"],
		["m-torn", undefined],
	]);
	expect(queuedTasks(home, 0)).toEqual([]);
	expect(boardContext("a", home)).toContain("recovered after tear");

	// Valid JSON line without trailing newline is still visible and survives subsequent appends.
	const m3Line = JSON.stringify({
		op: "post",
		message: { id: "m-nonl", from: "c", to: "a", kind: "note", text: "no newline yet", at: new Date().toISOString(), hops: 0 },
	});
	appendFileSync(path, m3Line);
	expect(readBoard(home).map((m) => m.id)).toEqual([m1.id, "m-torn", "m-nonl"]);
	appendFileSync(path, "\n");
	expect(readBoard(home).map((m) => m.id)).toEqual([m1.id, "m-torn", "m-nonl"]);

	// Truncation / in-place rewrite invalidates cache cleanly.
	const replacement = JSON.stringify({
		op: "post",
		message: { id: "m-fresh", from: "x", to: "y", kind: "task", text: "fresh board", at: new Date(Date.now() - 60_000).toISOString(), hops: 0, status: "queued" },
	});
	writeFileSync(path, `${replacement}\n`, { mode: 0o600 });
	expect(readBoard(home).map((m) => m.id)).toEqual(["m-fresh"]);
	expect(queuedTasks(home, 0).map((m) => m.id)).toEqual(["m-fresh"]);

	// postReply finds task in O(1) and updates status + appends reply.
	postReply(
		"m-fresh",
		"y",
		{
			id: "20261030-000000-aaaa",
			bot: "y",
			trigger: "bot",
			message: "fresh board",
			status: "ok",
			startedAt: new Date().toISOString(),
			tools: [],
			files: [],
			result: "all set",
		},
		home,
	);
	expect(queuedTasks(home, 0)).toEqual([]);
	expect(boardContext("x", home)).toContain("all set");
});

test("all-queued board over cap does not trigger infinite compaction churn", () => {
	const home = mkdtempSync(join(tmpdir(), "board-queued-cap-"));
	for (let i = 0; i < 15; i++) {
		postMessage({ from: "a", to: "b", kind: "task", text: `q${i}`, hops: 0 }, home);
	}
	// 15 queued tasks > keep * 2 (10), zero status lines, nothing droppable.
	expect(shouldCompactBoard(home, 5)).toBe(false);
	expect(compactBoard(home, 5)).toBe(0);
	expect(readBoard(home).length).toBe(15);
});
