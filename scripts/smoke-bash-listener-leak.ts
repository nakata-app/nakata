#!/usr/bin/env bun
// Regression: bashTool must not leak an abort listener per call on a long-lived,
// session-scoped AbortSignal. The listener is registered with { once: true },
// which self-removes only if it FIRES; on a normal (non-aborted) exit it used to
// stay attached, so a session that runs N bash commands accumulated N dead
// listeners (eventually Node's MaxListenersExceededWarning). The fix detaches
// the listener at settle() for every exit path.
//
// We instrument a real AbortController's signal, counting live "abort"
// listeners via add/remove interception, and assert the count returns to 0
// after each completed bash call.

import { bashTool } from "../src/tools/bash.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// Wrap a real signal so we can count its "abort" listeners. bashTool only uses
// addEventListener/removeEventListener/aborted, so a thin proxy is faithful.
function countingSignal(inner: AbortSignal): { signal: AbortSignal; live: () => number } {
	let live = 0;
	const proxy = {
		get aborted() { return inner.aborted; },
		get reason() { return (inner as { reason?: unknown }).reason; },
		addEventListener(type: string, cb: (ev: Event) => void, opts?: unknown) {
			if (type === "abort") live++;
			(inner.addEventListener as unknown as (t: string, c: (ev: Event) => void, o?: unknown) => void)(type, cb, opts);
		},
		removeEventListener(type: string, cb: (ev: Event) => void, opts?: unknown) {
			if (type === "abort") live = Math.max(0, live - 1);
			(inner.removeEventListener as unknown as (t: string, c: (ev: Event) => void, o?: unknown) => void)(type, cb, opts);
		},
		dispatchEvent(e: Event) { return inner.dispatchEvent(e); },
		onabort: null,
		throwIfAborted() { (inner as { throwIfAborted?: () => void }).throwIfAborted?.(); },
	};
	return { signal: proxy as unknown as AbortSignal, live: () => live };
}

async function main(): Promise<void> {
	const ac = new AbortController();
	const { signal, live } = countingSignal(ac.signal);
	const ctx: ToolContext = { cwd: "/tmp", env: {}, readFileState: new Map(), signal };

	// Run several quick, completing commands on the SAME signal.
	for (let i = 0; i < 5; i++) {
		const r = await bashTool.execute({ command: `echo hello-${i}` }, ctx);
		check(`bash call ${i} ran`, !r.isError && String(r.content).includes(`hello-${i}`));
	}

	// After all calls COMPLETED normally (no abort), no abort listener may remain.
	check(`no abort listeners leaked after 5 completed calls (live=${live()})`, live() === 0);

	// A call that is aborted mid-flight must also leave 0 listeners.
	const ac2 = new AbortController();
	const { signal: sig2, live: live2 } = countingSignal(ac2.signal);
	const ctx2: ToolContext = { cwd: "/tmp", env: {}, readFileState: new Map(), signal: sig2 };
	const p = bashTool.execute({ command: "sleep 5", timeout: 10_000 }, ctx2);
	setTimeout(() => ac2.abort(), 100);
	await p;
	check(`no abort listeners leaked after an aborted call (live=${live2()})`, live2() === 0);

	console.error(`\nsmoke-bash-listener-leak: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-bash-listener-leak] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
