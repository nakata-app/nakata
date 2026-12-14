import type { ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import {
	decideIdleWake,
	formatWireMessage,
	parseWireLine,
	WireListener,
	type WireMessage,
} from "../src/tools/wire-listener.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.log(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── 1. parseWireLine: every real display() variant, verified live 2026-07-27 ──
{
	const ask = parseWireLine("[ASK 019fa097] merhaba bob ilk ask");
	check("ASK parses kind/from/text", ask?.kind === "ask" && ask.from === "019fa097" && ask.text === "merhaba bob ilk ask");

	const share = parseWireLine("[SHARE:Decision 019fa097] karar push moduna geciyoruz");
	check(
		"SHARE parses type/from/text",
		share?.kind === "share" && share.shareType === "Decision" && share.from === "019fa097" && share.text === "karar push moduna geciyoruz",
	);

	const del = parseWireLine("[DELEGATE abc123] do the thing");
	check("DELEGATE parses", del?.kind === "delegate" && del.from === "abc123" && del.text === "do the thing");

	const reply = parseWireLine("[REPLY deadbeef] here is my answer");
	check("REPLY parses", reply?.kind === "reply" && reply.from === "deadbeef" && reply.text === "here is my answer");

	check("HB heartbeat is ignored", parseWireLine("[HB 019fa002@bob-host]") === null);
	check("Listening banner is ignored", parseWireLine("Listening as 019fa002...") === null);
	check("empty line is ignored", parseWireLine("") === null);
	check("blank/whitespace line is ignored", parseWireLine("   ") === null);
	check("non-bracket noise is ignored", parseWireLine("some random relay log") === null);
	check("bracket without close is ignored", parseWireLine("[ASK broken") === null);
	check("tag without from is ignored", parseWireLine("[ASK] no from") === null);

	// Payload may itself contain brackets; only the FIRST ] closes the tag.
	const brackets = parseWireLine("[ASK abc] see [this] and [that]");
	check("payload keeps internal brackets", brackets?.text === "see [this] and [that]");

	// Empty payload is a valid message (someone sent an empty string).
	const empty = parseWireLine("[ASK abc] ");
	check("empty payload still parses", empty?.kind === "ask" && empty.from === "abc" && empty.text === "");
}

// ── 2. formatWireMessage: one-line steering strings ──────────────────────────
{
	const a: WireMessage = { kind: "ask", from: "abc", text: "hi" };
	check("format ask", formatWireMessage(a) === "[wire abc · ask] hi");
	const s: WireMessage = { kind: "share", from: "abc", shareType: "Decision", text: "x" };
	check("format share carries type", formatWireMessage(s) === "[wire abc · Decision] x");
}

// ── Fake child process that we can feed stdout to, for deterministic tests ────
class FakeChild extends EventEmitter {
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	killed = false;
	killSignal: string | null = null;
	constructor() {
		super();
		(this.stdout as unknown as { setEncoding: (e: string) => void }).setEncoding = () => {};
		(this.stderr as unknown as { setEncoding: (e: string) => void }).setEncoding = () => {};
	}
	kill(sig?: string): boolean {
		this.killed = true;
		this.killSignal = sig ?? "SIGTERM";
		return true;
	}
	emitLine(line: string): void {
		this.stdout.emit("data", `${line}\n`);
	}
}
function fakeListener(over: Partial<ConstructorParameters<typeof WireListener>[0]> = {}) {
	const children: FakeChild[] = [];
	const listener = new WireListener({
		agent: "019fa002",
		binExists: () => true,
		reconnectBaseMs: 10,
		spawnFn: () => {
			const c = new FakeChild();
			children.push(c);
			return c as unknown as ChildProcessByStdio<null, Readable, Readable>;
		},
		...over,
	});
	return { listener, children };
}

// ── 3. start → banner → messages buffered → drain empties ────────────────────
await (async () => {
	const { listener, children } = fakeListener();
	listener.start();
	check("start spawns one child", children.length === 1);
	const c = children[0]!;
	c.emitLine("Listening as 019fa002...");
	check("banner marks status listening", listener.getStatus().status === "listening");
	c.emitLine("[ASK a] one");
	c.emitLine("[SHARE:Fact b] two");
	c.emitLine("[HB x@y]"); // ignored
	check("two real messages buffered, heartbeat dropped", listener.getStatus().queued === 2);
	const drained = listener.drainStrings();
	check("drainStrings returns both, formatted", drained.length === 2 && drained[0] === "[wire a · ask] one" && drained[1] === "[wire b · Fact] two");
	check("drain empties the queue", listener.getStatus().queued === 0);
	check("second drain is empty", listener.drain().length === 0);
	listener.stop();
	check("stop kills the child with SIGTERM", c.killed && c.killSignal === "SIGTERM");
})();

await (async () => {
	const { listener, children } = fakeListener({ accept: (m) => m.from === "allowed" });
	listener.start();
	const c = children[0]!;
	c.emitLine("[ASK denied] no");
	c.emitLine("[ASK allowed] yes");
	check(
		"admission gate drops unknown senders before queueing",
		listener.drainStrings().join("\n") === "[wire allowed · ask] yes",
	);
	listener.stop();
})();

// ── 3b. banner detection must not swallow a message that mentions the banner ─
await (async () => {
	const { listener, children } = fakeListener();
	listener.start();
	const c = children[0]!;
	c.emitLine("Listening as 019fa002...");
	// A real message whose PAYLOAD contains "Listening as " must still be kept:
	// banner detection is startsWith, not includes.
	c.emitLine("[ASK a] Listening as a decoy, do not drop me");
	check("message containing 'Listening as ' in payload is kept", listener.getStatus().queued === 1);
	check("kept message text is intact", listener.drain()[0]?.text === "Listening as a decoy, do not drop me");
	listener.stop();
})();

// ── 4. chunked stdout: a message split across two data events ─────────────────
await (async () => {
	const { listener, children } = fakeListener();
	listener.start();
	const c = children[0]!;
	c.stdout.emit("data", "[ASK a] hel");
	c.stdout.emit("data", "lo world\n");
	check("split line reassembles into one message", listener.getStatus().queued === 1);
	check("reassembled text is correct", listener.drainStrings()[0] === "[wire a · ask] hello world");
	listener.stop();
})();

// ── 5. maxQueue is a warning threshold: accepted work is never dropped ────────
await (async () => {
	const { listener, children } = fakeListener({ maxQueue: 3 });
	listener.start();
	const c = children[0]!;
	for (let i = 0; i < 5; i++) c.emitLine(`[ASK a] m${i}`);
	check("queue retains all accepted work past maxQueue", listener.getStatus().queued === 5);
	const texts = listener.drain().map((m) => m.text);
	check("no message is dropped, order preserved", texts.join(",") === "m0,m1,m2,m3,m4");
	listener.stop();
})();

// ── 6. reconnect on unexpected exit; stop() cancels pending reconnect ─────────
await (async () => {
	const { listener, children } = fakeListener({ reconnectBaseMs: 10 });
	listener.start();
	const c0 = children[0]!;
	c0.emit("exit", 0, null); // relay dropped
	check("reconnecting after unexpected exit", listener.getStatus().status === "reconnecting");
	await sleep(40);
	check("a new child was spawned on reconnect", children.length === 2);
	// Now stop while healthy and ensure no further spawn happens.
	listener.stop();
	const countAfterStop = children.length;
	children[1]!.emit("exit", 0, null); // exit AFTER stop must NOT reconnect
	await sleep(40);
	check("no reconnect after stop()", children.length === countAfterStop);
})();

// ── 7. start() is idempotent ─────────────────────────────────────────────────
await (async () => {
	const { listener, children } = fakeListener();
	listener.start();
	listener.start();
	check("double start spawns only once", children.length === 1);
	listener.stop();
})();

// ── 8. missing binary surfaces an error, does not spawn ──────────────────────
await (async () => {
	let errored = "";
	const { listener, children } = fakeListener({ binExists: () => false, onError: (m) => (errored = m) });
	listener.start();
	check("no spawn when binary missing", children.length === 0);
	check("missing binary reported via onError", errored.includes("not found"));
	check("status stays stopped", listener.getStatus().status === "stopped");
})();

// ── 9. onWake fires ONLY for ask/delegate (idle-wake loop-guard) ─────────────
await (async () => {
	const woke: string[] = [];
	const { listener, children } = fakeListener({
		onWake: (m) => woke.push(`${m.kind}:${m.text}`),
	});
	listener.start();
	const c = children[0]!;
	c.emitLine("[ASK a] please answer");
	c.emitLine("[DELEGATE b] do the task");
	c.emitLine("[REPLY c] here you go");
	c.emitLine("[SHARE:Fact d] fyi");
	check(
		"onWake fires for ask and delegate only",
		woke.length === 2 &&
			woke[0] === "ask:please answer" &&
			woke[1] === "delegate:do the task",
	);
	check(
		"reply and share never wake (no ping-pong / passive share)",
		!woke.some((w) => w.startsWith("reply:") || w.startsWith("share:")),
	);
	check(
		"all four messages are still queued regardless of wake",
		listener.getStatus().queued === 4,
	);
	listener.stop();
})();

// ── 10. decideIdleWake: sliding-window ping-pong brake ────────────────────
await (async () => {
	const budget = { minGapMs: 3000, windowMs: 60_000, maxPerWindow: 3 };
	// First wake always fires.
	const d1 = decideIdleWake([], 1000, budget);
	check("first idle-wake fires", d1.wake && d1.nextTimes.length === 1);
	// A second wake within the min-gap is debounced.
	const d2 = decideIdleWake([1000], 2000, budget);
	check("wake within min-gap is debounced", !d2.wake);
	// After the gap, the 2nd and 3rd wakes fire.
	const t = [1000];
	const d3 = decideIdleWake(t, 5000, budget);
	check("2nd wake after gap fires", d3.wake && d3.nextTimes.length === 2);
	const d4 = decideIdleWake(d3.nextTimes, 9000, budget);
	check("3rd wake after gap fires", d4.wake && d4.nextTimes.length === 3);
	// 4th wake in the same window is capped (the ping-pong brake).
	const d5 = decideIdleWake(d4.nextTimes, 13000, budget);
	check("4th wake in window is capped (ping-pong brake)", !d5.wake);
	// Once the window slides past the old wakes, waking is allowed again.
	const d6 = decideIdleWake(d4.nextTimes, 1000 + 60_001, budget);
	check("window slide re-opens waking", d6.wake);
})();

console.log(`\nsmoke-wire-listener: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
