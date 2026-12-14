#!/usr/bin/env bun
// Smoke test for src/tools/registry.ts: the ToolRegistry collection and the
// makeExecuteTool() dispatcher the engine's runAgent() drives. ToolRegistry is
// used as plumbing in smoke-hooks-integration, but makeExecuteTool was a
// zero-reference export and its ERROR CONTRACT had no assertions. That contract
// is robustness-critical: a tool whose execute() throws must come back as
// { isError: true } with the message, NEVER re-thrown, or one bad tool call
// would crash the whole agent loop. Every value was captured with a bun probe
// against the real module first. Hermetic (fake in-memory tools, a {} context),
// pure ASCII.
//
// Pins: makeExecuteTool injects ctx.toolCatalog and refreshes it after dynamic
// registration; an unknown tool name yields an isError result listing the
// available tools (or "(none)" for an empty registry); a tool that throws an
// Error returns its .message, and a thrown non-Error returns String(err), both
// with isError true and without rejecting; a known tool's result passes through
// verbatim. ToolRegistry.register rejects a duplicate name, get() returns
// undefined for a miss, all() preserves insertion order, and toDefinitions()
// maps inputSchema -> parametersJsonSchema.

import { makeExecuteTool, ToolRegistry } from "../src/tools/registry.ts";
import type { Tool, ToolContext } from "../src/tools/types.ts";
import type { ToolCall } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// A minimal in-memory tool. execute ignores ctx, so a {} context is enough.
function tool(name: string, execute: Tool["execute"]): Tool {
	return { name, description: `${name} desc`, inputSchema: { type: "object" }, readOnly: true, execute };
}
const callOf = (name: string): ToolCall => ({ name, input: {} } as unknown as ToolCall);

async function main(): Promise<void> {
	const reg = new ToolRegistry();
	reg.register(tool("ok", async () => ({ content: "OK!" })));
	reg.register(tool("boomErr", async () => { throw new Error("kaboom"); }));
	reg.register(tool("boomStr", async () => { throw "stringfail"; }));

	// - makeExecuteTool: toolCatalog injection -
	const ctx = {} as ToolContext;
	const exec = makeExecuteTool(reg, ctx);
	check("makeExecuteTool injects the tool catalog (name + description) when absent", eq(ctx.toolCatalog, [
		{ name: "ok", description: "ok desc" },
		{ name: "boomErr", description: "boomErr desc" },
		{ name: "boomStr", description: "boomStr desc" },
	]));
	const dynamic = new ToolRegistry();
	dynamic.register(tool("first", async () => ({ content: "first" })));
	const dynamicCtx = {} as ToolContext;
	const dynamicExec = makeExecuteTool(dynamic, dynamicCtx);
	dynamic.register(tool("late", async () => ({ content: "late" })));
	await dynamicExec(callOf("late"));
	check("makeExecuteTool refreshes toolCatalog after dynamic registration", eq(dynamicCtx.toolCatalog, [
		{ name: "first", description: "first desc" },
		{ name: "late", description: "late desc" },
	]));

	// - makeExecuteTool: dispatch + error contract -
	check("a known tool's result passes through verbatim", eq(await exec(callOf("ok")), { content: "OK!" }));

	const unknown = await exec(callOf("nope"));
	check("an unknown tool yields isError with the name and the available list", unknown.isError === true && unknown.content === 'Unknown tool: "nope". Available: ok, boomErr, boomStr');

	const emptyExec = makeExecuteTool(new ToolRegistry(), {} as ToolContext);
	const emptyUnknown = await emptyExec(callOf("x"));
	check("an unknown tool against an empty registry lists Available: (none)", emptyUnknown.isError === true && emptyUnknown.content === 'Unknown tool: "x". Available: (none)');

	const thrownErr = await exec(callOf("boomErr"));
	check("a tool that throws an Error returns its message with isError (no re-throw)", thrownErr.isError === true && thrownErr.content === "kaboom");

	const thrownStr = await exec(callOf("boomStr"));
	check("a tool that throws a non-Error returns String(err) with isError", thrownStr.isError === true && thrownStr.content === "stringfail");

	// - ToolRegistry -
	let dupThrew = false;
	try { reg.register(tool("ok", async () => ({ content: "" }))); } catch { dupThrew = true; }
	check("ToolRegistry.register throws on a duplicate name", dupThrew);
	check("ToolRegistry.get returns undefined for a miss", reg.get("absent") === undefined);
	check("ToolRegistry.all preserves insertion order", eq(reg.all().map((t) => t.name), ["ok", "boomErr", "boomStr"]));
	check("ToolRegistry.toDefinitions maps inputSchema -> parametersJsonSchema", eq(reg.toDefinitions().find((d) => d.name === "ok"), {
		name: "ok",
		description: "ok desc",
		parametersJsonSchema: { type: "object" },
	}));

	console.error(`\nsmoke-tool-registry: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-tool-registry crashed:", e);
	process.exit(1);
});
