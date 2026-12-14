import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBotSendTool } from "../tools/bot-send.ts";
import { saveBot, type Bot } from "./bot.ts";
import { boardContext, compactBoard, markDelivered, MAX_HOPS, postMessage, queuedTasks, readBoard, setStatus } from "./board.ts";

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
