import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoRouteModel } from "../agent/query-routing.ts";
import type { QueryOptions } from "../agent/query.ts";
import { RouteHistory } from "./adaptive.ts";

const current = "claude-opus-5";
const fast = "claude-haiku-5-5";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "adaptive-"));
	const history = new RouteHistory(dir);
	function route(model = current, pinned = false, enable = true) {
		const opts = { autoRoute: enable, modelPinned: pinned, session: {}, model,
			provider: { type: "anthropic" }, messages: [{ type: "user", content: "hello" }] } as unknown as QueryOptions;
		const record = autoRouteModel(opts, history);
		return { model: opts.model, record };
	}
	function seed(model: string, ms: number, count = 5, at = Date.now()) {
		for (let i = 0; i < count; i++) history.record({ provider: "anthropic", task: "chat", model, ms, at, result: "verified" });
	}
	return { route, seed, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("only switches after five observations and respects pins and disable", () => {
	const f = fixture();
	try {
		expect(f.route().model).toBe(current);
		f.seed(current, 5000);
		f.seed(fast, 100, 4);
		expect(f.route().model).toBe(current);
		f.route(fast, true).record?.("verified");
		expect(f.route().model).toBe(fast);
		expect(f.route(current, true).model).toBe(current);
		expect(f.route(current, false, false).model).toBe(current);
		f.route(fast, true).record?.("error");
		expect(f.route().model).toBe(current);
	} finally { f.close(); }
});

test("stale samples, marginal improvements and failed tasks cannot win", () => {
	const f = fixture();
	try {
		f.seed(current, 1000);
		f.seed(fast, 1, 5, Date.now() - 90_000_000);
		expect(f.route().model).toBe(current);
		f.seed(fast, 950);
		expect(f.route().model).toBe(current);
		f.seed(fast, 1, 8);
		f.route(fast, true).record?.("failed");
		expect(f.route().model).toBe(current);
	} finally { f.close(); }
});

test("runQuery dispatches the selected model and records the actual outcome", () => {
	const dir = mkdtempSync(join(tmpdir(), "adaptive-query-"));
	try {
		const result = Bun.spawnSync([process.execPath, "-e", `
			import { runQuery } from "./src/agent/query.ts";
			import { RouteHistory } from "./src/cost-router/adaptive.ts";
			import { createSession } from "./src/session/store.ts";
			import { readFileSync } from "node:fs";
			import assert from "node:assert/strict";
			const cwd = process.env.HOME;
			process.chdir(cwd);
			const history = new RouteHistory();
			for (const [model, ms] of [["claude-opus-5", 5000], ["claude-haiku-5-5", 100]]) {
				for (let i = 0; i < 5; i++) history.record({ at: Date.now(), provider: "anthropic", task: "chat", model, ms, result: "verified" });
			}
			let sent;
			const provider = { type: "anthropic", model: "claude-opus-5", async *complete(req) {
				sent = req.model;
				yield {type: "text", content: "Hello!"};
				yield {type: "done", stopReason: "stop"};
			}};
			for await (const e of runQuery({ provider, model: provider.model, autoRoute: true,
				session: { handle: createSession(cwd), cwd }, systemPrompt: "test", maxTokens: 100,
				tools: [], executeTool: async () => ({content: ""}), messages: [{type: "user", content: "hello"}] })) {
				if (e.type === "error") throw Error(e.error);
			}
			assert.equal(sent, "claude-haiku-5-5");
			const rows = readFileSync(cwd + "/.svelka/route-history.jsonl", "utf8").trim().split("\\n");
			assert.equal(rows.length, 11);
			const last = JSON.parse(rows.at(-1));
			assert.equal(last.model, sent);
			assert.equal(last.result, "verified");
		`], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, HOME: dir, NAKATA_ADAPTIVE_ROUTER: "1" }, timeout: 8000 });
		if (result.exitCode !== 0) throw Error(result.stderr.toString());
	} finally { rmSync(dir, { recursive: true, force: true }); }
}, 10000);
