#!/usr/bin/env bun

// Smoke: the NDJSON stream-json event mode. Hermetic (no network, no model):
// feeds a fake EngineEvent generator through emitStreamJson and asserts event
// ordering, stdout purity (each written line is exactly one JSON object),
// the single terminal result line, and error serialization.

import type { EngineEvent } from "../src/agent/engine.ts";
import {
	emitStreamJson,
	streamJsonEventLine,
	streamJsonResultLine,
} from "../src/cli/stream-json.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
};

const SESSION = "smoke-session";

async function runStream(
	events: EngineEvent[],
	write: (line: string) => void,
): Promise<Awaited<ReturnType<typeof emitStreamJson>>> {
	async function* gen() {
		for (const ev of events) yield ev;
	}
	return emitStreamJson(gen(), SESSION, write);
}

function parseAll(lines: string[]): Record<string, unknown>[] {
	return lines.map((l, i) => {
		try {
			return JSON.parse(l) as Record<string, unknown>;
		} catch (err) {
			return {
				type: "parse-error",
				line: i,
				raw: l,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	});
}

async function main() {
	// 1. Ordering + event shapes on a representative stream.
	const lines: string[] = [];
	const outcome = await runStream(
		[
			{ type: "text", content: "hello" },
			{
				type: "tool_call",
				toolCall: { id: "call-1", name: "Read", input: { path: "/tmp/a" } },
			},
			{
				type: "tool_result",
				toolResult: { toolCallId: "call-1", content: "file" },
			},
			{ type: "text", content: "world" },
			{ type: "done", stopReason: "end_turn" },
		],
		(l) => lines.push(l),
	);
	const parsed = parseAll(lines);
	check(
		"every line parses as exactly one JSON object (stdout purity)",
		parsed.every((p) => p.type !== "parse-error"),
	);
	check(
		"event order preserved",
		JSON.stringify(parsed.map((p) => p.type)) ===
			JSON.stringify(["text", "tool_call", "tool_result", "text", "result"]),
	);
	check("text line carries content", parsed[0].content === "hello");
	check(
		"tool_call keeps its id and name",
		parsed[1].id === "call-1" && parsed[1].name === "Read",
	);
	check(
		"tool_result keeps its id",
		parsed[2].id === "call-1" && parsed[2].is_error === false,
	);
	check(
		"exactly one terminal result line",
		parsed.filter((p) => p.type === "result").length === 1,
	);
	check(
		"terminal result carries session and is_error:false",
		parsed[4].type === "result" &&
			parsed[4].session_id === SESSION &&
			parsed[4].is_error === false &&
			parsed[4].stop_reason === "end_turn",
	);
	check("done exits 0", outcome.exitCode === 0);

	// 2. Error serialization: error event line + terminal result is_error:true.
	const errLines: string[] = [];
	const errOutcome = await runStream(
		[
			{ type: "text", content: "partial" },
			{ type: "error", error: "boom", stopReason: "max_turns" },
		],
		(l) => errLines.push(l),
	);
	const errParsed = parseAll(errLines);
	check(
		"error event serializes",
		errParsed[1].type === "error" && errParsed[1].content === "boom",
	);
	check(
		"error terminal result is_error:true with stop_reason",
		errParsed[2].type === "result" &&
			errParsed[2].is_error === true &&
			errParsed[2].stop_reason === "max_turns",
	);
	check("error exits 1", errOutcome.exitCode === 1);
	check("error outcome carries message", errOutcome.error === "boom");

	// 3. Generator exhausted without done/error is an incomplete execution and
	// still guarantees one error terminator.
	const exLines: string[] = [];
	const exOutcome = await runStream([{ type: "text", content: "only" }], (l) =>
		exLines.push(l),
	);
	const exParsed = parseAll(exLines);
	check(
		"exhausted stream still emits one error result line",
		exParsed.length === 2 &&
			exParsed[1].type === "result" &&
			exParsed[1].is_error === true,
	);
	check("exhausted exits 1", exOutcome.exitCode === 1);

	// 4. Diagnostics-only events contribute no stdout line.
	const diagLines: string[] = [];
	await runStream(
		[
			{ type: "thinking", content: "hmm" },
			{ type: "turn_done" },
			{ type: "done" },
		],
		(l) => diagLines.push(l),
	);
	check(
		"thinking/turn_done emit no stdout line",
		diagLines.length === 1 && diagLines[0].includes('"type":"result"'),
	);

	// 5. Streaming text deltas stay separate lines, never merged.
	const deltaLines: string[] = [];
	await runStream(
		[
			{ type: "text", content: "a" },
			{ type: "text", content: "b" },
			{ type: "done" },
		],
		(l) => deltaLines.push(l),
	);
	const deltaParsed = parseAll(deltaLines);
	check(
		"each text delta is its own line",
		deltaParsed[0].type === "text" &&
			deltaParsed[0].content === "a" &&
			deltaParsed[1].type === "text" &&
			deltaParsed[1].content === "b",
	);

	// 6. Serialization helpers are stable on their own.
	const evLine = streamJsonEventLine({
		type: "tool_call",
		toolCall: { id: "x", name: "Bash", input: { command: "ls" } },
	});
	const resLine = streamJsonResultLine("s1", false, { stopReason: "end_turn" });
	check(
		"helper: tool_call line shape",
		evLine !== null && evLine.type === "tool_call" && evLine.id === "x",
	);
	check(
		"helper: result line shape",
		resLine.type === "result" &&
			resLine.session_id === "s1" &&
			resLine.is_error === false,
	);

	console.error(`\nsmoke-stream-json: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(
		`[smoke-stream-json] FATAL ${err instanceof Error ? err.stack : String(err)}`,
	);
	process.exit(1);
});
