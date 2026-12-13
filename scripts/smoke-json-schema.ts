#!/usr/bin/env bun
// Smoke test: the --json-schema headless flag PARSE GUARDS (edge-case-first).
// The schema is validated as JSON up front, before any model call, so every bad
// value must exit 2 with its own error message and never reach a provider. A
// valid schema must pass the guard (and then fail later only on "no prompt").
// Hermetic: malformed values short-circuit before the network, so no live model.

import { spawnSync } from "node:child_process";
import { extractJsonCandidates, extractJsonValue } from "../src/utils/extract-json.ts";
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

const ENTRY = new URL("../bin/svelka.ts", import.meta.url).pathname;
const HERMETIC_ENV = {
	...process.env,
	SVELKA_MEMORY_PER_TURN: "0",
	SVELKA_MEMORY_WRITEBACK: "0",
	SVELKA_MEMORY_FEEDBACK: "0",
};

// Run headless with the given argv; return { code, stderr }. A prompt is supplied
// so the ONLY thing that can fail early is the --json-schema guard itself.
function run(args: string[]): { code: number; stderr: string } {
	const r = spawnSync("bun", [ENTRY, "-p", "hi", ...args], {
		encoding: "utf8",
		env: HERMETIC_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

// 1. Malformed JSON → exit 2, "not valid JSON".
{
	const r = run(["--json-schema", "notjson"]);
	check("malformed JSON exits 2", r.code === 2);
	check("malformed JSON explains why", r.stderr.includes("not valid JSON"));
}

// 2. A JSON array is not a schema → exit 2.
{
	const r = run(["--json-schema", "[1,2]"]);
	check("array exits 2", r.code === 2);
	check("array names the problem", r.stderr.includes("must be a JSON object"));
}

// 3. A scalar is not a schema → exit 2.
{
	const r = run(["--json-schema", "42"]);
	check("scalar exits 2", r.code === 2);
}

// 4. Missing value (flag is the last token) → exit 2, "requires a JSON Schema".
{
	const r = spawnSync("bun", [ENTRY, "-p", "hi", "--json-schema"], {
		encoding: "utf8",
		env: HERMETIC_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	check("missing value exits 2", (r.status ?? -1) === 2);
	check(
		"missing value asks for a schema",
		(r.stderr ?? "").includes("requires a JSON Schema"),
	);
}

// 5. The value must not swallow the next flag: `--json-schema -p` → missing value.
{
	const r = spawnSync("bun", [ENTRY, "--json-schema", "-p", "hi"], {
		encoding: "utf8",
		env: HERMETIC_ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	check("value starting with '-' treated as missing", (r.status ?? -1) === 2);
}

// 6. A valid schema PASSES the guard: with no prompt it must fall through to the
//    generic "no prompt" error (exit 1), proving the schema itself was accepted
//    and did NOT trigger the exit-2 guard.
{
	const r = spawnSync(
		"bun",
		[ENTRY, "--json-schema", '{"type":"object","properties":{"n":{"type":"number"}}}'],
		{ encoding: "utf8", env: HERMETIC_ENV, stdio: ["ignore", "pipe", "pipe"] },
	);
	check("valid schema is not rejected by the guard", (r.status ?? -1) !== 2);
	check(
		"valid schema reaches the 'no prompt' path",
		(r.stderr ?? "").includes("no prompt"),
	);
}

// ── extractJsonValue: the chatty-model recovery path (edge-case-first) ─────────
// A model rarely returns bare JSON; it wraps the value in reasoning, a preamble
// sentence, or a fence. Each case must still yield the exact value.
function eq(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
const ADA = { name: "Ada Lovelace", birthYear: 1815, field: "mathematician" };

check("bare JSON parses", eq(extractJsonValue('{"name":"Ada Lovelace","birthYear":1815,"field":"mathematician"}'), ADA));
check(
	"preamble + JSON (real haiku output shape)",
	eq(extractJsonValue('<think>reasoning here</think>\n\nI\'ll extract it.{"name":"Ada Lovelace","birthYear":1815,"field":"mathematician"}'), ADA),
);
check(
	"```json fenced block",
	eq(extractJsonValue('Here you go:\n```json\n{"name":"Ada Lovelace","birthYear":1815,"field":"mathematician"}\n```\nDone.'), ADA),
);
check("array value", eq(extractJsonValue("The list is [1,2,3] as requested."), [1, 2, 3]));
check(
	"brace inside a string does not break scanning",
	eq(extractJsonValue('answer: {"note":"a } brace in text","n":1}'), { note: "a } brace in text", n: 1 }),
);
check("nested object recovered from prose", eq(extractJsonValue('result {"a":{"b":2}} ok'), { a: { b: 2 } }));
check("no JSON present → undefined", extractJsonValue("there is nothing here") === undefined);
check("trailing prose after JSON still parses last balanced object", eq(extractJsonValue('{"x":1} and then {"y":2}'), { y: 2 }));

// The schema-restatement trap: a model that self-validates often prints BOTH the
// data and the schema. All candidates must be returned so the caller can pick the
// one that satisfies the schema (the schema object itself will not).
{
	const schema = {
		type: "object",
		properties: { name: { type: "string" }, birthYear: { type: "number" }, field: { type: "string" } },
		required: ["name", "birthYear", "field"],
	};
	const chatty =
		`I'll validate the data ${JSON.stringify(ADA)} against the schema ${JSON.stringify(schema)}.`;
	const cands = extractJsonCandidates(chatty);
	check("both data and schema are extracted as candidates", cands.length === 2);
	// Emulate headless: last candidate that validates wins → the data, not the schema.
	let picked: unknown;
	for (let k = cands.length - 1; k >= 0; k--) {
		if (!validateSchema(cands[k], schema)) {
			picked = cands[k];
			break;
		}
	}
	check("schema-conformant candidate is picked over the restated schema", eq(picked, ADA));
}

console.error(`\njson-schema: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
