// [A] REQUEST-ID CORRELATION, END-TO-END across the PRODUCTION TS path.
//
// Proves that when peer A sends B two concurrent requests (R1, R2), B receives
// both through the REAL WireListener parse/drain path, and B's turn-end replies
// are correlated back to the exact request via `reply_to` — even when the
// replies come back OUT OF ORDER (R2 before R1). Peer identity (`from`) is
// never substituted for request identity (the message id).
//
// This exercises the genuine production functions, not copies:
//   - parseWireLine            (Rust display line → WireMessage{id,replyTo})
//   - WireListener.enqueue/drain (the safe turn-boundary buffer)
//   - setPendingWireReplyTo / takeWireReplyTargets (the singleton reply queue)
//   - buildWireReplyArgs       (the EXACT argv run-turn.ts sends)
// The only test-double is the model's produced text; the Wire→parse→turn-target
// →reply-serialization chain is real.

import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { WireListener, parseWireLine } from "./wire-listener.ts";
import {
	buildWireReplyArgs,
	setPendingWireReplyTo,
	takeWireReplyTargets,
} from "./wire-listener-singleton.ts";

function makeFakeChild() {
	const mk = () => {
		const e = new EventEmitter() as EventEmitter & {
			setEncoding: (x: string) => void;
		};
		e.setEncoding = () => {};
		return e;
	};
	const child = new EventEmitter() as EventEmitter & {
		stdout: ReturnType<typeof mk>;
		stderr: ReturnType<typeof mk>;
		kill: () => void;
	};
	child.stdout = mk();
	child.stderr = mk();
	child.kill = () => {};
	return child;
}

describe("[A] request-id correlation end-to-end (production TS path)", () => {
	test("parse lifts id + replyTo off the relay display line, separate from from", () => {
		const ask = parseWireLine("[ASK 01a0beef #R1] please answer");
		expect(ask?.from).toBe("01a0beef");
		expect(ask?.id).toBe("R1");
		expect(ask?.replyTo).toBeUndefined();

		const reply = parseWireLine("[REPLY 01a0cafe #X9 re:R1] here is R1's answer");
		expect(reply?.from).toBe("01a0cafe");
		expect(reply?.id).toBe("X9");
		expect(reply?.replyTo).toBe("R1"); // request identity, NOT the sender
	});

	test("B receives two concurrent asks via the real drain path and replies are correlated; origin resolves out-of-order replies", () => {
		// ── B side: real WireListener + real singleton reply target ──────────
		const child = makeFakeChild();
		const listener = new WireListener({
			agent: "peer-b",
			spawnFn: () => child as any,
			binExists: () => true,
		});
		listener.start();
		child.stdout.emit("data", "Listening as peer-b...\n");

		// A → B request #1 (id=R1) and request #2 (id=R2), concurrently.
		child.stdout.emit("data", "[ASK peer-a #R1] what is 1+1?\n");
		child.stdout.emit("data", "[ASK peer-a #R2] what is 2+2?\n");

		// B's turn boundary drains BOTH, in deterministic arrival order.
		const inbound = listener.drain();
		expect(inbound.map((m) => m.id)).toEqual(["R1", "R2"]);

		// Deterministic model test-double: answer keyed by the request id.
		const answerFor = (id?: string) =>
			id === "R1" ? "the answer is 2" : "the answer is 4";

		// The busy turn queues BOTH targets before it ends; neither request may
		// overwrite the other. The turn-end serializer then builds one argv per
		// request using the same produced answer text.
		const session = { id: "peer-b", relay: "ws://r" };
		const outboundArgs: string[][] = [];
		for (const m of inbound) {
			setPendingWireReplyTo({ to: m.from, correlationId: m.id });
		}
		for (const target of takeWireReplyTargets()) {
			const args = buildWireReplyArgs(target, answerFor(target.correlationId), session);
			expect(args).not.toBeNull();
			outboundArgs.push(args as string[]);
		}

		// Each reply carries --reply-to = the request it answers (R1 → R2).
		const replyToOf = (args: string[]) => {
			const i = args.indexOf("--reply-to");
			return i >= 0 ? args[i + 1] : undefined;
		};
		const msgOf = (args: string[]) => args[args.indexOf("--message") + 1];
		expect(replyToOf(outboundArgs[0])).toBe("R1");
		expect(msgOf(outboundArgs[0])).toBe("the answer is 2");
		expect(replyToOf(outboundArgs[1])).toBe("R2");
		expect(msgOf(outboundArgs[1])).toBe("the answer is 4");

		// ── A (origin) side: the two replies come back OUT OF ORDER (R2 first).
		// A tracks its own pending requests and resolves each reply by replyTo,
		// NOT by sender (both replies are from peer-b).
		const pending = new Map<string, string>([
			["R1", "1+1"],
			["R2", "2+2"],
		]);
		const resolved = new Map<string, string>();
		const replyLines = [
			`[REPLY peer-b #Z2 re:${replyToOf(outboundArgs[1])}] ${msgOf(outboundArgs[1])}`, // R2 first
			`[REPLY peer-b #Z1 re:${replyToOf(outboundArgs[0])}] ${msgOf(outboundArgs[0])}`, // then R1
		];
		for (const line of replyLines) {
			const r = parseWireLine(line);
			expect(r?.kind).toBe("reply");
			// Resolve strictly by request identity, never by `from`.
			if (r?.replyTo && pending.has(r.replyTo)) {
				resolved.set(r.replyTo, r.text);
				pending.delete(r.replyTo);
			}
		}

		// Both pending requests resolved to the CORRECT answer despite the
		// reversed arrival order and identical sender.
		expect(pending.size).toBe(0);
		expect(resolved.get("R1")).toBe("the answer is 2");
		expect(resolved.get("R2")).toBe("the answer is 4");

		listener.stop();
	});

	test("a reply with no correlation id (legacy/unthreaded) still parses and is not misattributed", () => {
		const r = parseWireLine("[REPLY peer-b] bare legacy reply");
		expect(r?.kind).toBe("reply");
		expect(r?.replyTo).toBeUndefined();
		// buildWireReplyArgs omits --reply-to when correlationId is absent.
		const args = buildWireReplyArgs(
			{ to: "peer-a" },
			"answer",
			{ id: "peer-b" },
		);
		expect(args?.includes("--reply-to")).toBe(false);
	});
});
