import { afterEach, afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mnemonTool } from "./mnemon.ts";
import type { ToolContext } from "./types.ts";

const ctx = {} as ToolContext;

const PREV_HOME = process.env.NAKATA_RUNTIME_HOME;
const PREV_PROFILE = process.env.PROFILE;
const home = mkdtempSync(join(tmpdir(), "mnemon-tool-"));
process.env.NAKATA_RUNTIME_HOME = home;
delete process.env.PROFILE;

afterAll(() => {
	rmSync(home, { recursive: true, force: true });
	if (PREV_HOME === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = PREV_HOME;
	if (PREV_PROFILE === undefined) delete process.env.PROFILE;
	else process.env.PROFILE = PREV_PROFILE;
});

afterEach(() => {
	mnemonTool.execute({ action: "clear", namespace: "toolspec" }, ctx);
});

const seed = {
	action: "remember",
	namespace: "toolspec",
	entities: [
		{ id: "outage", label: "API outage", kind: "event" },
		{ id: "deepseek", label: "DeepSeek", kind: "provider" },
		{ id: "svelka", label: "Svelka CLI", kind: "project" },
	],
	edges: [
		{ from: "outage", to: "deepseek", relation: "causes", context: "provider blackout" },
		{ from: "deepseek", to: "svelka", relation: "powers", at: 1_700_000_000_000 },
	],
};

describe("Mnemon tool", () => {
	test("remember then recall by entity returns the typed edge", async () => {
		const wrote = await mnemonTool.execute(seed, ctx);
		expect(wrote.isError).not.toBe(true);
		expect(wrote.content).toContain("+3 nodes");
		expect(wrote.content).toContain("+2 edges");

		const recall = await mnemonTool.execute(
			{ action: "recall", namespace: "toolspec", entities_query: ["svelka"] },
			ctx,
		);
		expect(recall.isError).not.toBe(true);
		expect(recall.content).toContain("DeepSeek powers Svelka CLI");
	});

	test("recall with semantic query matches context evidence", async () => {
		await mnemonTool.execute(seed, ctx);
		const recall = await mnemonTool.execute(
			{ action: "recall", namespace: "toolspec", views: ["semantic"], query: "provider blackout" },
			ctx,
		);
		expect(recall.isError).not.toBe(true);
		expect(recall.content).toContain("API outage causes DeepSeek");
	});

	test("trace reports incoming causes and outgoing effects on the causal axis", async () => {
		await mnemonTool.execute(seed, ctx);
		const trace = await mnemonTool.execute(
			{ action: "trace", namespace: "toolspec", entities_query: ["svelka"] },
			ctx,
		);
		expect(trace.isError).not.toBe(true);
		// svelka has one incoming causal-taxis edge only if the relation were causal;
		// here only outage->deepseek is 'causes', so deepseek trace is the causal case.
		const traceDeepseek = await mnemonTool.execute(
			{ action: "trace", namespace: "toolspec", entities_query: ["deepseek"] },
			ctx,
		);
		expect(traceDeepseek.isError).not.toBe(true);
		expect(traceDeepseek.content).toContain("why it happens");
		expect(traceDeepseek.content).toContain("outage causes deepseek");
	});

	test("edges with unknown endpoints are counted as dropped, query still succeeds", async () => {
		const wrote = await mnemonTool.execute(
			{
				action: "remember",
				namespace: "toolspec",
				entities: [{ id: "a", label: "A" }],
				edges: [{ from: "a", to: "ghost", relation: "relates_to" }],
			},
			ctx,
		);
		expect(wrote.isError).not.toBe(true);
		expect(wrote.content).toContain("1 edges dropped");
	});

	test("clear wipes the namespace", async () => {
		await mnemonTool.execute(seed, ctx);
		const cleared = await mnemonTool.execute({ action: "clear", namespace: "toolspec" }, ctx);
		expect(cleared.isError).not.toBe(true);
		const recall = await mnemonTool.execute(
			{ action: "recall", namespace: "toolspec", entities_query: ["svelka"] },
			ctx,
		);
		expect(recall.content).toContain("no related edges found");
	});

	test("unknown action and invalid namespace surface errors", async () => {
		const bad = await mnemonTool.execute({ action: "rename" }, ctx);
		expect(bad.isError).toBe(true);
		const badNs = await mnemonTool.execute(
			{ action: "recall", namespace: "a/b", entities_query: ["x"] },
			ctx,
		);
		expect(badNs.isError).toBe(true);
	});
});
