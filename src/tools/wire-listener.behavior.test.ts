// Behavioral proof for the WireListener execution lifecycle. These drive the
// REAL WireListener with an injected fake `wire listen` child (no relay, no
// binary), feeding it the exact stdout lines the Rust `display()` prints. They
// prove the contract requirements that were previously only asserted by prose:
//
//   [C] idle peer: an inbound ask fires the wake sink (idle → scheduled)
//   [D] busy peer: an inbound ask is buffered and surfaced at the next drain
//                  (the safe turn boundary), never lost
//   [E] duplicate delivery: a replayed line does not double-fire the wake sink
//                           beyond what dedup allows (see relay-side replay too)
//   [F] loop prevention: a `reply` NEVER fires the wake sink (no ping-pong),
//                        and decideIdleWake caps wakes-per-window
//   [multi] several queued messages drain deterministically in arrival order

import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import {
	WireListener,
	decideIdleWake,
	parseWireLine,
} from "./wire-listener.ts";

/** A minimal fake `wire listen` child: an EventEmitter with stdout/stderr. */
function makeFakeChild() {
	const stdout = new EventEmitter() as EventEmitter & {
		setEncoding: (e: string) => void;
	};
	stdout.setEncoding = () => {};
	const stderr = new EventEmitter() as EventEmitter & {
		setEncoding: (e: string) => void;
	};
	stderr.setEncoding = () => {};
	const child = new EventEmitter() as EventEmitter & {
		stdout: typeof stdout;
		stderr: typeof stderr;
		kill: (s?: string) => void;
	};
	child.stdout = stdout;
	child.stderr = stderr;
	child.kill = () => {};
	return child;
}

/** Build a listener wired to a fresh fake child, capturing wake/inbound. */
function harness() {
	const child = makeFakeChild();
	const wakes: string[] = [];
	const inbound: string[] = [];
	const listener = new WireListener({
		agent: "self",
		spawnFn: () => child as any,
		binExists: () => true,
		onWake: (m) => wakes.push(`${m.kind}:${m.from}`),
		onInbound: (m) => inbound.push(`${m.kind}:${m.from}`),
	});
	listener.start();
	// Simulate the relay's "connected" banner so status becomes listening.
	child.stdout.emit("data", "Listening as self...\n");
	return { child, listener, wakes, inbound };
}

describe("WireListener execution lifecycle", () => {
	test("[C] idle peer: an inbound ask fires the wake sink", () => {
		const { child, wakes } = harness();
		child.stdout.emit("data", "[ASK peer-a] are you editing view.ts?\n");
		expect(wakes).toEqual(["ask:peer-a"]);
	});

	test("[D] busy peer: messages are buffered and drained in arrival order", () => {
		const { child, listener } = harness();
		// Simulate a turn already running: nothing drains yet.
		child.stdout.emit("data", "[ASK peer-a] first\n");
		child.stdout.emit("data", "[DELEGATE peer-b] second\n");
		child.stdout.emit("data", "[ASK peer-c] third\n");
		// At the safe turn boundary the agent loop drains — nothing was lost and
		// order is deterministic (arrival order).
		const drained = listener.drain().map((m) => `${m.kind}:${m.from}`);
		expect(drained).toEqual(["ask:peer-a", "delegate:peer-b", "ask:peer-c"]);
		// Second drain is empty: draining clears the buffer (no double-processing).
		expect(listener.drain()).toEqual([]);
	});

	test("[F] loop prevention: a reply never fires the wake sink", () => {
		const { child, wakes, inbound } = harness();
		child.stdout.emit("data", "[REPLY peer-a] here is my answer\n");
		// The reply is surfaced (inbound) but MUST NOT wake an idle session:
		// two idle agents replying to each other would ping-pong forever.
		expect(inbound).toEqual(["reply:peer-a"]);
		expect(wakes).toEqual([]);
	});

	test("[F] share is passive: surfaced but never wakes", () => {
		const { child, wakes, inbound } = harness();
		child.stdout.emit("data", "[SHARE:Fact peer-a] a shared fact\n");
		expect(inbound).toEqual(["share:peer-a"]);
		expect(wakes).toEqual([]);
	});

	test("partial stdout chunks assemble into whole lines", () => {
		const { child, listener } = harness();
		child.stdout.emit("data", "[ASK peer-a] split ");
		child.stdout.emit("data", "across chunks\n");
		const drained = listener.drain();
		expect(drained).toHaveLength(1);
		expect(drained[0].text).toBe("split across chunks");
	});

	test("heartbeats and the banner never become messages", () => {
		const { child, listener, wakes, inbound } = harness();
		child.stdout.emit("data", "[HB abc@host]\n");
		child.stdout.emit("data", "Listening as self...\n");
		expect(listener.drain()).toEqual([]);
		expect(wakes).toEqual([]);
		expect(inbound).toEqual([]);
	});

	test("JSON ready event marks the listener healthy without queueing a message", () => {
		const child = makeFakeChild();
		const listener = new WireListener({
			agent: "self",
			binExists: () => true,
			spawnFn: () => child as never,
		});
		listener.start();
		expect(listener.getStatus().status).toBe("starting");
		child.stdout.emit("data", '{"type":"ready","id":"self"}\n');
		expect(listener.getStatus().status).toBe("listening");
		expect(listener.drain()).toEqual([]);
		listener.stop();
	});
});

describe("[F] decideIdleWake ping-pong brake", () => {
	const budget = { minGapMs: 100, windowMs: 1000, maxPerWindow: 3 };

	test("caps wakes per window and debounces bursts", () => {
		let times: number[] = [];
		// A burst of 5 asks in the same window: only maxPerWindow (3) wake.
		let wakeCount = 0;
		for (let i = 0; i < 5; i++) {
			const now = i * 150; // > minGapMs apart, all within windowMs
			const d = decideIdleWake(times, now, budget);
			times = d.nextTimes;
			if (d.wake) wakeCount++;
		}
		expect(wakeCount).toBe(3);
	});

	test("debounces two wakes closer than minGapMs", () => {
		const first = decideIdleWake([], 0, budget);
		expect(first.wake).toBe(true);
		const tooSoon = decideIdleWake(first.nextTimes, 50, budget);
		expect(tooSoon.wake).toBe(false);
	});
});

describe("[E] parse is stable (no duplicate-shaped false positives)", () => {
	test("a payload containing 'Listening as' is not swallowed as the banner", () => {
		// The banner match is startsWith on the trimmed line; a real message
		// begins with '[', so this must parse as a message, not vanish.
		const msg = parseWireLine("[ASK peer-a] Listening as a habit is good");
		expect(msg).not.toBeNull();
		expect(msg?.text).toBe("Listening as a habit is good");
	});

	test("JSON share type preserves the legacy title-case API", () => {
		const msg = parseWireLine(
			'{"type":"share","from":"peer-a","id":"s1","share_type":"decision","content":"ship it"}',
		);
		expect(msg?.kind).toBe("share");
		expect(msg?.shareType).toBe("Decision");
	});
});

describe("request isolation and delivery integrity", () => {
 test("ANSI marker before bracket parses", () => {
  expect(parseWireLine("\x1b[32m●\x1b[0m [ASK peer #id] hello")?.text).toBe("hello");
 });
 test("JSONL preserves multiline payload and reply status", () => {
  const {child,listener}=harness();
  child.stdout.emit("data", JSON.stringify({type:"reply",from:"peer",id:"r",reply_to:"q",status:"completed",payload:"first\nsecond"})+"\n");
  expect(listener.takeReply("peer","q")?.text).toBe("first\nsecond");
 });
 test("busy context folds in requests, inbox drains never consume requests", () => {
  const {child,listener}=harness();
  child.stdout.emit("data","[ASK peer #a] job\n[SHARE:Fact other #s] context\n");
  expect(listener.drainStrings()).toEqual(["[wire peer · ask] job", "[wire other · Fact] context"]);
  expect(listener.takeNextRequest()).toBeNull();
 });
 test("replayed id cannot queue or wake twice even after consumption", () => {
  const {child,listener,wakes}=harness();
  child.stdout.emit("data","[ASK peer #a] job\n");
  listener.drain();
  child.stdout.emit("data","[ASK peer #a] job\n");
  expect(wakes).toHaveLength(1);
  expect(listener.peek()).toEqual([]);
 });
 test("ack does not satisfy substantive reply waiter, consumed reply leaves no context", () => {
  const {child,listener}=harness();
  child.stdout.emit("data",JSON.stringify({type:"reply",from:"peer",id:"ack",reply_to:"q",status:"acknowledged",payload:"on it"})+"\n");
  expect(listener.takeReply("peer","q")).toBeNull();
  child.stdout.emit("data",JSON.stringify({type:"reply",from:"peer",id:"r",reply_to:"q",status:"completed",payload:"result"})+"\n");
  expect(listener.takeReply("peer","q")?.id).toBe("r");
  expect(listener.drainStrings().some(s=>s.includes("result"))).toBe(false);
 });
 test("losing request claim is displayed but never executable", () => {
  const child=makeFakeChild(); const inbound:string[]=[]; const wakes:string[]=[];
  const listener=new WireListener({agent:"self",binExists:()=>true,spawnFn:()=>child as never,claimRequest:()=>false,onInbound:m=>inbound.push(m.text),onWake:m=>wakes.push(m.text)});
  listener.start(); child.stdout.emit("data","[ASK peer #a] other owns\n");
  expect(inbound).toEqual(["other owns"]); expect(wakes).toEqual([]);
  expect(listener.takeNextRequest()).toBeNull(); expect(listener.drainStrings()).toEqual([]);
  listener.stop();
 });
 test("queue pressure reports warning and preserves pending requests", () => {
  const child=makeFakeChild(); const errors:string[]=[];
  const listener=new WireListener({agent:"self",binExists:()=>true,spawnFn:()=>child as never,maxQueue:1,onError:m=>errors.push(m)});
  listener.start(); child.stdout.emit("data","[ASK peer #a] first\n[ASK peer #b] second\n");
  expect(listener.peek()).toHaveLength(2); expect(errors).toHaveLength(1); listener.stop();
 });
 test("old child exit and data cannot corrupt restarted listener", () => {
  const old=makeFakeChild(),fresh=makeFakeChild(); let spawned=0;
  const listener=new WireListener({agent:"self",binExists:()=>true,spawnFn:()=> (++spawned===1?old:fresh) as never});
  listener.start();listener.stop();listener.start();
  fresh.stdout.emit("data","Listening as self...\n"); old.emit("exit",0);
  old.stdout.emit("data","[ASK peer #ghost] stale\n");
  expect(listener.getStatus().status).toBe("listening");expect(listener.peek()).toEqual([]);listener.stop();
 });
});

 test("direct push delivers every kind immediately with zero inbox retention", () => {
  const child = makeFakeChild();
  const received: string[] = [];
  const listener = new WireListener({ agent: "self", directPush: true,
   spawnFn: () => child as any, binExists: () => true,
   onInbound: (message) => received.push(message.kind) });
  listener.start();
  for (const kind of ["ask", "delegate", "share", "reply"]) {
   child.stdout.emit("data", JSON.stringify({ type: kind, from: "peer", id: kind,
    payload: "hello", task: "hello", content: "hello" }) + "\n");
  }
  expect(received).toEqual(["ask", "delegate", "share", "reply"]);
  expect(listener.getStatus().queued).toBe(0);
  expect(listener.drain()).toEqual([]);
  listener.stop();
 });
