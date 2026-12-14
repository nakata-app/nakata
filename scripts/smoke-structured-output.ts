#!/usr/bin/env bun
// Smoke test: StructuredOutput tool (B-4) + the shared schema validator. Edge-case
// first: the load-bearing checks are the TYPE-MISMATCH cases the old validator let
// through (type:object matching a string, type:array matching an object), which a
// standalone model-facing validator must reject.

import { structuredOutputTool } from "../src/tools/structured-output.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { validateSchema } from "../src/utils/schema-validate.ts";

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

function ctx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	// ── shared validator: happy paths ─────────────────────────────────────────
	check("valid object passes", validateSchema({ a: 1 }, { type: "object", properties: { a: { type: "number" } }, required: ["a"] }) === null);
	check("valid array passes", validateSchema([1, 2], { type: "array", items: { type: "number" } }) === null);
	check("valid scalar passes", validateSchema("hi", { type: "string" }) === null);
	check("valid enum passes", validateSchema("b", { enum: ["a", "b"] }) === null);

	// ── shared validator: error paths ─────────────────────────────────────────
	check("missing required reported", validateSchema({}, { type: "object", properties: { a: { type: "number" } }, required: ["a"] }) === "missing required property: a");
	check("required key absent from properties still enforced", validateSchema({}, { type: "object", required: ["x"] }) === "missing required property: x");
	check("nested type mismatch reports path", validateSchema({ a: "no" }, { type: "object", properties: { a: { type: "number" } } }) === "a: expected number, got string");
	check("array item mismatch reports index", validateSchema(["ok", 5], { type: "array", items: { type: "string" } }) === "[1]: expected string, got number");
	check("enum violation reported", typeof validateSchema("z", { enum: ["a", "b"] }) === "string");
	check("minimum violation reported", validateSchema(3, { type: "number", minimum: 5 }) === "value 3 < minimum 5");
	check("maximum violation reported", validateSchema(9, { type: "number", maximum: 5 }) === "value 9 > maximum 5");

	// ── EDGE: type-mismatch the OLD validator wrongly accepted ─────────────────
	check("type:object vs string is REJECTED (was a false-pass)", validateSchema("hello", { type: "object" }) !== null);
	check("type:object vs array is REJECTED", validateSchema([1], { type: "object" }) !== null);
	check("type:object vs null is REJECTED", validateSchema(null, { type: "object" }) !== null);
	check("type:array vs object is REJECTED (was a false-pass)", validateSchema({ a: 1 }, { type: "array" }) !== null);
	check("type:array vs string is REJECTED", validateSchema("nope", { type: "array" }) !== null);

	// A model-supplied schema is untrusted: a pathologically deep one must be
	// rejected at the depth cap, not recurse until the stack overflows.
	{
		let deepSchema: Record<string, unknown> = { type: "object", properties: { n: { type: "string" } } };
		let deepValue: unknown = { n: "x" };
		for (let i = 0; i < 100; i++) {
			deepSchema = { type: "object", properties: { n: deepSchema } };
			deepValue = { n: deepValue };
		}
		const r = validateSchema(deepValue, deepSchema);
		check("deeply nested schema rejected at the depth cap (no stack overflow)", typeof r === "string" && r.includes("depth"));
	}

	// ── tool: success ──────────────────────────────────────────────────────────
	{
		const r = await structuredOutputTool.execute(
			{ data: { name: "svelka", count: 3 }, schema: { type: "object", properties: { name: { type: "string" }, count: { type: "number" } }, required: ["name", "count"] } },
			ctx(),
		);
		check("valid data succeeds", !r.isError && r.content.startsWith("valid"));
		check("success echoes canonical JSON", r.content.includes("\"name\": \"svelka\""));
	}
	{
		// A scalar value validated against a scalar schema.
		const r = await structuredOutputTool.execute({ data: 42, schema: { type: "number", minimum: 0 } }, ctx());
		check("scalar data succeeds", !r.isError && r.content.includes("42"));
	}
	{
		// `data` may legitimately be a falsy value (0/false/null/"").
		const r = await structuredOutputTool.execute({ data: false, schema: { type: "boolean" } }, ctx());
		check("falsy data (false) is accepted, not treated as missing", !r.isError);
	}

	// ── tool: validation failures the model must fix ──────────────────────────
	{
		const r = await structuredOutputTool.execute({ data: { name: "x" }, schema: { type: "object", properties: { name: { type: "string" } }, required: ["name", "age"] } }, ctx());
		check("missing required field fails with the field name", Boolean(r.isError) && r.content.includes("age"));
	}
	{
		const r = await structuredOutputTool.execute({ data: { n: "str" }, schema: { type: "object", properties: { n: { type: "number" } } } }, ctx());
		check("type mismatch fails", Boolean(r.isError) && r.content.includes("expected number"));
	}
	{
		const r = await structuredOutputTool.execute({ data: "hi", schema: { type: "object" } }, ctx());
		check("type:object vs string fails at the tool layer", Boolean(r.isError) && r.content.includes("expected object"));
	}

	// ── tool: input guards ─────────────────────────────────────────────────────
	check("missing data key errors", Boolean((await structuredOutputTool.execute({ schema: { type: "string" } }, ctx())).isError));
	check("data: undefined errors (cannot JSON round-trip)", Boolean((await structuredOutputTool.execute({ data: undefined, schema: { type: "string" } }, ctx())).isError));
	check("missing schema errors", Boolean((await structuredOutputTool.execute({ data: 1 }, ctx())).isError));
	check("non-object schema errors", Boolean((await structuredOutputTool.execute({ data: 1, schema: "string" }, ctx())).isError));
	check("array schema (not a schema object) errors", Boolean((await structuredOutputTool.execute({ data: 1, schema: [1, 2] }, ctx())).isError));

	console.error(`\nsmoke-structured-output: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-structured-output] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
