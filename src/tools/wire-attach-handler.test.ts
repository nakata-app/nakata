import { afterEach, expect, test } from "bun:test";
import { WireListener, type WireMessage } from "./wire-listener.ts";
import { __setWireListenerForTest, drainWireStrings, setWireAttachHandler, takeWireReplyTargets } from "./wire-listener-singleton.ts";

// A listener that never connects; messages are pushed straight into its queue.
function listenerWith(messages: WireMessage[]): WireListener {
	const l = new WireListener({ agent: "sess-A", relay: "ws://127.0.0.1:1" });
	const enqueue = (l as unknown as { enqueue(m: WireMessage): void }).enqueue.bind(l);
	for (const m of messages) enqueue(m);
	return l;
}

afterEach(() => {
	__setWireListenerForTest(null);
	setWireAttachHandler(undefined);
	// Draining an ask registers a reply target in module state; take it so it
	// cannot leak into other test files that run in the same process.
	takeWireReplyTargets();
});

test("an inbound ask attaches WireSend so the one-call hint holds under tiered tools", () => {
	const attached: string[][] = [];
	setWireAttachHandler((names) => attached.push(names));
	__setWireListenerForTest(listenerWith([{ kind: "ask", from: "01a10035", id: "m1", text: "17 çarpı 23 kaç?" } as WireMessage]));
	const out = drainWireStrings();
	expect(out).toHaveLength(1);
	expect(out[0]).toContain("Answer with ONE call: WireSend");
	expect(attached).toEqual([["WireSend"]]);
	expect(takeWireReplyTargets()).toEqual([{ to: "01a10035", correlationId: "m1" }]);
});

test("a passive share does not attach anything", () => {
	const attached: string[][] = [];
	setWireAttachHandler((names) => attached.push(names));
	__setWireListenerForTest(listenerWith([{ kind: "share", from: "01a10035", id: "m2", text: "fyi" } as WireMessage]));
	expect(drainWireStrings()).toHaveLength(1);
	expect(attached).toEqual([]);
});

test("without a listener nothing is drained or attached", () => {
	const attached: string[][] = [];
	setWireAttachHandler((names) => attached.push(names));
	expect(drainWireStrings()).toEqual([]);
	expect(attached).toEqual([]);
});
