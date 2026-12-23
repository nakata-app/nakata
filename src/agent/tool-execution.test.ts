import { expect, test } from "bun:test";
import { executeTurnTools, type ToolRunner } from "./tool-execution.ts";
import { LocalToolOperationManager } from "./operation-runtime.ts";
import { withProgressGuard } from "./tool-runner.ts";
import type { ToolCall } from "../types/core.ts";

const call = (id: string, name = "Read"): ToolCall => ({ id, name, input: {} });

test("standalone executor streams fast results while preserving original indices", async () => {
	let release!: () => void;
	const slow = new Promise<void>(resolve => { release = resolve; });
	const gated: string[] = [];
	const runner: ToolRunner = {
		gate: async c => { gated.push(c.id); return { approved: true }; },
		exec: async c => { if (c.id === "slow") await slow; return { content: c.id }; },
		isConcurrencySafe: () => true,
	};
	const stream = executeTurnTools([call("slow"), call("fast")], {
		executeTool: async () => { throw new Error("legacy executor must not run"); }, toolRunner: runner,
	});
	const timer = setTimeout(release, 1000);
	try {
		const first = await stream.next();
		expect(first.value).toEqual({ index: 1, result: { content: "fast" } });
		expect(gated).toEqual(["slow", "fast"]);
		release();
		expect((await stream.next()).value).toEqual({ index: 0, result: { content: "slow" } });
		expect((await stream.next()).done).toBe(true);
	} finally { clearTimeout(timer); release(); await stream.return(undefined); }
});

test("state-changing tools finish before the next permission gate", async () => {
	const order: string[] = [];
	const runner: ToolRunner = {
		gate: async c => { order.push(`gate:${c.id}`); return { approved: true }; },
		exec: async c => { order.push(`exec:${c.id}`); return { content: "ok" }; },
		isConcurrencySafe: name => name === "Read",
	};
	for await (const _ of executeTurnTools([call("before"), call("write", "Write"), call("after")], {
		executeTool: runner.exec, toolRunner: runner,
	})) { /* consume results */ }
	expect(order).toEqual(["gate:before", "exec:before", "gate:write", "exec:write", "gate:after", "exec:after"]);
});

test("concurrency classifier failures fail closed to serial execution", async () => {
	const order: string[] = [];
	const runner: ToolRunner = {
		gate: async c => { order.push(`gate:${c.id}`); return { approved: true }; },
		exec: async c => { order.push(`exec:${c.id}`); return { content: c.id }; },
		isConcurrencySafe: () => { throw new Error("classifier unavailable"); },
	};
	const results = [];
	for await (const result of executeTurnTools([call("a"), call("b")], {
		executeTool: runner.exec,
		toolRunner: runner,
	})) results.push(result);
	expect(results.map(result => result.result.content)).toEqual(["a", "b"]);
	expect(order).toEqual(["gate:a", "exec:a", "gate:b", "exec:b"]);
});

test("cancellation during permission approval prevents execution and subsequent prompts", async () => {
	const controller = new AbortController();
	let gates = 0;
	let executions = 0;
	const runner: ToolRunner = {
		gate: async () => { gates++; controller.abort(); return { approved: true }; },
		exec: async () => { executions++; return { content: "unexpected" }; },
		isConcurrencySafe: () => true,
	};
	const results = [];
	for await (const result of executeTurnTools([call("a"), call("b")], { executeTool: runner.exec, toolRunner: runner, signal: controller.signal })) results.push(result);
	expect(gates).toBe(1);
	expect(executions).toBe(0);
	expect(results.map(r => r.result.isError)).toEqual([true, true]);
});

test("legacy execution stays serial, folds failures and bounds tool output", async () => {
	const results = [];
	for await (const result of executeTurnTools([call("broken"), call("large")], {
		executeTool: async c => { if (c.id === "broken") throw new Error("broken tool"); return { content: "x".repeat(400_001) }; },
	})) results.push(result);
	expect(results[0]).toEqual({ index: 0, result: { content: "broken tool", isError: true } });
	expect(results[1]?.result.content).toContain("1 characters omitted");
	expect(results[1]?.result.content).toContain('complete="false"');
	expect(results[1]?.result.content.length).toBeLessThan(400_500);
});

test("screenshots survive oversized and binary-like tool-output safeguards", async () => {
	const images = [{ mediaType: "image/png", data: "ZmFrZS1zY3JlZW5zaG90" }];
	const results = [];
	for await (const result of executeTurnTools([call("large", "ComputerScreenshot")], {
		executeTool: async () => ({ content: "x".repeat(400_001), images }),
	})) results.push(result);
	expect(results[0]?.result.content).toContain("tool result truncated");
	expect(results[0]?.result.images).toEqual(images);
	const binaryResults = [];
	for await (const result of executeTurnTools([call("binary", "ComputerScreenshot")], {
		executeTool: async () => ({ content: "\u0000\u0001\u0002Mach-O" + "\u0000A\u0003B".repeat(200), images }),
	})) binaryResults.push(result);
	expect(binaryResults[0]?.result.content).toContain("binary tool output blocked");
	expect(binaryResults[0]?.result.images).toEqual(images);
});

test("binary-like tool output is blocked before it enters model context", async () => {
	const binary = "\u0000\u0001\u0002Mach-O" + "\u0000A\u0003B".repeat(200);
	const results = [];
	for await (const result of executeTurnTools([call("binary", "Read")], { executeTool: async () => ({ content: binary }) })) results.push(result);
	expect(results[0]?.result.content).toContain("binary tool output blocked");
	expect(results[0]?.result.content).not.toContain("Mach-O");
	expect(results[0]?.result.content.length).toBeLessThan(300);
});

test("ANSI escape sequences in CLI tool output are not misclassified as binary", async () => {
	const ansiTscOutput =
		"\u001b[41m\u001b[37m                This is not the tsc command you are looking for                \u001b[0m\n" +
		"\u001b[31merror TS2304:\u001b[0m Cannot find name \u001b[36m'calculateTotal'\u001b[0m.\n";
	const results = [];
	for await (const result of executeTurnTools([call("tsc", "Bash")], { executeTool: async () => ({ content: ansiTscOutput }) })) results.push(result);
	expect(results[0]?.result.content).not.toContain("binary tool output blocked");
	expect(results[0]?.result.content).toContain("This is not the tsc command you are looking for");
});

test("bounded tool output preserves terminal failure evidence", async () => {
	const tail = "\nFINAL_ASSERTION_FAILED: expected 1, received 2\nexit code 1";
	const content = `setup: integration suite\n${"x".repeat(500_000)}${tail}`;
	const results = [];
	for await (const result of executeTurnTools([call("test", "Bash")], {
		executeTool: async () => ({ content, isError: true }),
	})) results.push(result);
	const bounded = results[0]?.result;
	expect(bounded?.isError).toBe(true);
	expect(bounded?.content).toContain("setup: integration suite");
	expect(bounded?.content).toContain("FINAL_ASSERTION_FAILED: expected 1, received 2");
	expect(bounded?.content).toContain("exit code 1");
	expect(bounded?.content).toContain("omitted from middle");
	expect(bounded?.content).toContain('<tool-observation id="obs_');
	expect(bounded?.content).toContain('complete="false"');
	expect(bounded?.content).toContain('recovery="narrow_or_persist"');
	expect(bounded?.content).toContain("the observation is incomplete");
	expect(bounded?.content.length).toBeLessThan(400_500);
});

test("abort releases a pending permission gate and late approval cannot execute", async () => {
	const controller = new AbortController();
	let approve!: (value: { approved: true }) => void;
	const approval = new Promise<{ approved: true }>(resolve => { approve = resolve; });
	let executions = 0;
	let enterGate!: () => void;
	const gateEntered = new Promise<void>(resolve => { enterGate = resolve; });
	const runner: ToolRunner = { gate: () => { enterGate(); return approval; }, exec: async () => { executions++; return { content: "bad" }; }, isConcurrencySafe: () => true };
	const stream = executeTurnTools([call("pending"), call("next")], { executeTool: runner.exec, toolRunner: runner, signal: controller.signal });
	const next = stream.next();
	await gateEntered;
	controller.abort();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const first = await Promise.race([next, new Promise<"blocked"> (resolve => { timer = setTimeout(() => resolve("blocked"), 100); })]);
		expect(first).not.toBe("blocked");
		approve({ approved: true });
		const firstResult = await next;
		expect(firstResult.done).toBe(false);
		const results = [firstResult.value!];
		for await (const result of stream) results.push(result);
		expect(results.map(result => result.index)).toEqual([0, 1]);
		expect(results.map(result => result.result.isError)).toEqual([true, true]);
		expect(executions).toBe(0);
	} finally { clearTimeout(timer); approve({ approved: true }); await next; await stream.return(undefined); }
});

test("abort keeps an active mutation barrier until execution actually settles", async () => {
	const controller = new AbortController();
	let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	let started!: () => void;
	const running = new Promise<void>(resolve => { started = resolve; });
	const executions: string[] = [];
	const stream = executeTurnTools([call("write", "Write"), call("after")], { signal: controller.signal, executeTool: async c => { executions.push(c.id); started(); await blocked; return { content: "finished" }; } });
	let settled = false;
	const next = stream.next().then(value => { settled = true; return value; });
	await running;
	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 10));
	expect(settled).toBe(false);
	release();
	expect((await next).value?.result.content).toBe("finished");
	for await (const _ of stream) { /* drain */ }
	expect(executions).toEqual(["write"]);
});


test("shared operation manager consumes each concurrent settlement exactly once", async () => {
	const manager = new LocalToolOperationManager();
	let releaseSlow!: () => void;
	const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
	const runner: ToolRunner = {
		gate: async () => ({ approved: true }),
		exec: async c => { if (c.id === "slow") await slow; return { content: c.id }; },
		isConcurrencySafe: () => true,
	};
	const stream = executeTurnTools([call("slow"), call("fast")], {
		executeTool: runner.exec, toolRunner: runner, operationManager: manager,
	});
	const first = await stream.next();
	expect(first.value).toEqual({ index: 1, result: { content: "fast" } });
	releaseSlow();
	expect((await stream.next()).value).toEqual({ index: 0, result: { content: "slow" } });
	expect((await stream.next()).done).toBe(true);
});

test("safe batch dispatches operations without waiting for execution", async () => {
	const manager = new LocalToolOperationManager();
	let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	const runner: ToolRunner = { gate: async () => ({ approved: true }), exec: async c => { if (c.id === "slow") await blocked; return { content: c.id }; }, isConcurrencySafe: () => true };
	const { startSafeToolBatch } = await import("./tool-execution.ts");
	const batch = await startSafeToolBatch([call("slow"), call("fast")], { toolRunner: runner, operationManager: manager });
	expect(batch?.operations).toHaveLength(2);
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(manager.get(batch!.operations[0]!.operationId)?.status).toBe("running");
	expect(manager.get(batch!.operations[1]!.operationId)?.status).toBe("completed");
	release();
	await Promise.all(batch!.operations.map(op => manager.wait(op.operationId)));
});

test("safe batch refuses mixed mutation batches", async () => {
	const { startSafeToolBatch } = await import("./tool-execution.ts");
	const manager = new LocalToolOperationManager();
	const runner: ToolRunner = { gate: async () => ({ approved: true }), exec: async c => ({ content: c.id }), isConcurrencySafe: name => name === "Read" };
	expect(await startSafeToolBatch([call("read"), call("write", "Write")], { toolRunner: runner, operationManager: manager })).toBeUndefined();
});

test("progress guard suppresses a third identical read-only observation", async () => {
	let executions = 0;
	const guarded = withProgressGuard({
		gate: async () => ({ approved: true }),
		exec: async () => { executions++; return { content: "same bytes" }; },
	}, name => name === "Read");
	const mk = (id: string): ToolCall => ({ id, name: "Read", input: { path: "src/a.ts", offset: 0 } });
	expect((await guarded.exec(mk("r1"))).content).toBe("same bytes");
	expect((await guarded.exec(mk("r2"))).content).toBe("same bytes");
	const third = await guarded.exec(mk("r3"));
	expect(executions).toBe(2);
	expect(third.content).toContain('<no-progress duplicate="true"');
	expect(third.content).toContain("Re-plan");
});

test("progress guard invalidates observations after a mutation", async () => {
	let reads = 0;
	const guarded = withProgressGuard({
		gate: async () => ({ approved: true }),
		exec: async c => c.name === "Read" ? { content: `read-${++reads}` } : { content: "edited" },
	}, name => name === "Read");
	const read = (id: string): ToolCall => ({ id, name: "Read", input: { path: "src/a.ts" } });
	await guarded.exec(read("r1"));
	await guarded.exec({ id: "w1", name: "Edit", input: { path: "src/a.ts" } });
	const after = await guarded.exec(read("r2"));
	expect(after.content).toBe("read-2");
	expect(reads).toBe(2);
});

test("TodoWrite and WebFetch declare concurrencySafe: true", async () => {
	const { todoWriteTool } = await import("../tools/todo-write.ts");
	const { webFetchTool } = await import("../tools/web-fetch.ts");
	expect(todoWriteTool.concurrencySafe).toBe(true);
	expect(webFetchTool.concurrencySafe).toBe(true);
});

test("parallel batches sharing a manager never steal each other's completions", async () => {
	const manager = new LocalToolOperationManager();
	let waits = 0;
	const wait = manager.wait.bind(manager);
	manager.wait = id => { waits++; return wait(id); };
	let running = 0;
	let peak = 0;
	const collect = async (prefix: string) => {
		const calls = Array.from({ length: 32 }, (_, i) => call(prefix + i));
		const runner: ToolRunner = {
			isConcurrencySafe: () => true,
			gate: async () => ({ approved: true }),
			exec: async c => {
				peak = Math.max(peak, ++running);
				await Bun.sleep(prefix === "slow" ? 4 : 1);
				running--;
				return { content: c.id };
			},
		};
		const seen = new Set<number>();
		for await (const { index, result } of executeTurnTools(calls, {
			executeTool: runner.exec, toolRunner: runner, operationManager: manager,
		})) {
			expect(result.content).toBe(calls[index].id);
			expect(seen.has(index)).toBe(false);
			seen.add(index);
		}
		expect(seen.size).toBe(32);
	};
	await Promise.all([collect("slow"), collect("fast")]);
	expect(waits).toBe(64);
	expect(peak).toBeGreaterThan(1);
	expect(peak).toBeLessThanOrEqual(20);
});

test("a pending permission prompt does not hide a completed sibling", async () => {
	const permit = Promise.withResolvers<void>();
	const runner: ToolRunner = {
		isConcurrencySafe: () => true,
		gate: async c => {
			if (c.id === "second") await permit.promise;
			return { approved: true };
		},
		exec: async c => ({ content: c.id }),
	};
	const stream = executeTurnTools([call("first"), call("second")], {
		executeTool: runner.exec, toolRunner: runner,
	});
	expect((await stream.next()).value).toEqual({ index: 0, result: { content: "first" } });
	permit.resolve();
	expect((await stream.next()).value).toEqual({ index: 1, result: { content: "second" } });
	expect((await stream.next()).done).toBe(true);
});
