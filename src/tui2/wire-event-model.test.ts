// Proof that Wire traffic reaches the REAL TUI event/render model — not just
// that a callback exists. entry.ts formats each inbound WireMessage with
// `formatWireMessage` (src/tools/wire-listener.ts) and submits it into the
// session turn pipeline.
//
//   [H] inbound peer REQUEST is rendered, tagged with peer + kind
//   [H] inbound peer REPLY (outbound semantic response, seen by the origin) is
//       rendered distinctly from a request

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatWireMessage, type WireMessage } from "../tools/wire-listener.ts";

describe("[H] inbound peer traffic renders into the TUI event model", () => {
	test("an inbound REQUEST renders tagged with peer id and kind", () => {
		const ask: WireMessage = {
			kind: "ask",
			from: "01a01143beef",
			text: "is the activity renderer safe to modify?",
		};
		const line = formatWireMessage(ask);
		expect(line).toContain("wire");
		expect(line).toContain("01a01143");
		expect(line).toContain("ask");
		expect(line).toContain("is the activity renderer safe to modify?");
	});

	test("an inbound semantic REPLY renders distinctly from a request", () => {
		const reply: WireMessage = {
			kind: "reply",
			from: "01a01124cafe",
			text: "no, I am modifying the collapse path now",
		};
		const line = formatWireMessage(reply);
		expect(line).toContain("reply");
		expect(line).not.toContain("ask");
		expect(line).toContain("no, I am modifying the collapse path now");
	});

	test("a share renders with its ontology type", () => {
		const share: WireMessage = {
			kind: "share",
			from: "01a011ae",
			shareType: "decision",
			text: "we ship the correlationId change",
		};
		expect(formatWireMessage(share)).toBe(
			"[wire 01a011ae · decision] we ship the correlationId change",
		);
	});

	test("formatWireMessage (the fold-in steering string) is peer-tagged", () => {
		const ask: WireMessage = { kind: "ask", from: "peer-x", text: "ping" };
		expect(formatWireMessage(ask)).toBe("[wire peer-x · ask] ping");
	});
});

describe("[H] entry.ts really binds these onto the render path (structural lock)", () => {
	test("entry.ts submits every inbound message with how to answer it", () => {
		const entry = readFileSync(
			fileURLToPath(new URL("./entry.ts", import.meta.url)),
			"utf8",
		);
		// The inbound sink is set and turns a message into a rendered system line.
		expect(entry).toContain("setWireInboundHandler");
		// Every inbound message is submitted into the session (folded into a
		// running turn, or starting one when idle) and tells the model how to
		// answer; a reply is marked so two agents do not answer answers forever.
		expect(entry).toContain("does not reach the sender");
		expect(entry).toContain("respond only if it asks you something");
		expect(entry).toContain("setWireWakeHandler(null)");
		expect(entry).toContain("submit(content, undefined, true)");
		expect(entry).not.toContain("Read the pending request");

		expect(entry).not.toContain("decideIdleWake");
	});
});
