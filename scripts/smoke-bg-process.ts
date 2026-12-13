#!/usr/bin/env bun
// Smoke test for src/tools/bg-process.ts. Locks the cursor-after-cap fix: once a
// background stream exceeds OUTPUT_CAP_BYTES, the retained window drops its front,
// but cursors stay ABSOLUTE (total bytes ever written) so incremental polls keep
// showing new output instead of returning "" forever. Also checks the basic
// spawn -> output -> exit path. Spawns a real short process; no network.

import {
	type BgExitInfo,
	getOutput,
	setBackgroundExitListener,
	spawnBackground,
} from "../src/tools/bg-process.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const CAP = 1_048_576; // must match OUTPUT_CAP_BYTES

async function waitDone(id: string, timeoutMs = 15_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		const o = getOutput(id);
		if (!o || !o.running) return;
		if (Date.now() - start > timeoutMs) throw new Error("bg process timeout");
		await new Promise((r) => setTimeout(r, 25));
	}
}

async function main(): Promise<void> {
	const env = process.env as Record<string, string>;

	// ── basic spawn -> output -> exit ───────────────────────────────────────────
	{
		const { id } = spawnBackground("printf 'hello-bg'", { cwd: "/tmp", env });
		await waitDone(id);
		const o = getOutput(id)!;
		check("basic: captures stdout", o.stdout === "hello-bg");
		check("basic: exits 0, not running", o.running === false && o.exitCode === 0);
		check("basic: cursor equals output length", o.stdoutCursor === "hello-bg".length);
		check("unknown id → null", getOutput("bg_nope") === null);
	}

	// ── THE FIX: >cap output keeps cursors absolute, new output stays visible ────
	{
		// 1.5 MB of 'x' on stdout (exceeds the 1 MB cap by 0.5 MB).
		const total = 1_500_000;
		const { id } = spawnBackground(`head -c ${total} /dev/zero | tr '\\0' 'x'`, { cwd: "/tmp", env });
		await waitDone(id);
		const o = getOutput(id)!;
		check("cap: retained window is bounded by the cap", o.stdout.length <= CAP);
		check("cap: cursor is the ABSOLUTE total, not the capped window (the fix)", o.stdoutCursor === total);
		check("cap: total exceeds the window (front was dropped)", o.stdoutCursor > o.stdout.length);

		// A second poll from the returned cursor yields nothing new (all consumed),
		// and does NOT crash or re-deliver, even though the window front was dropped.
		const o2 = getOutput(id, { sinceStdout: o.stdoutCursor })!;
		check("cap: incremental poll at cursor returns empty (no re-delivery)", o2.stdout === "");
		check("cap: cursor is stable across polls", o2.stdoutCursor === total);

		// A cursor pointing INTO already-dropped data must clamp, not go negative:
		// it returns the whole current window rather than throwing / mis-slicing.
		const o3 = getOutput(id, { sinceStdout: 10 })!;
		check("cap: stale cursor into dropped prefix clamps to window (no negative slice)", o3.stdout.length === o.stdout.length && o3.stdout.length > 0);
	}

	// ── exit listener: CC-parity background-task notification hook ──────────────
	{
		const fired: BgExitInfo[] = [];
		setBackgroundExitListener((info) => fired.push(info));
		const { id } = spawnBackground("exit 3", { cwd: "/tmp", env });
		await waitDone(id);
		// The close handler fires notifyExit synchronously with the close event,
		// which waitDone observes via running=false; yield once to be safe.
		await new Promise((r) => setTimeout(r, 25));
		check("exit listener: fired exactly once", fired.length === 1);
		check("exit listener: carries id + exit code", fired[0]?.id === id && fired[0]?.exitCode === 3);
		check("exit listener: duration is non-negative", (fired[0]?.durationMs ?? -1) >= 0);

		// A throwing listener must never break exit handling.
		setBackgroundExitListener(() => {
			throw new Error("listener bug");
		});
		const { id: id2 } = spawnBackground("printf ok", { cwd: "/tmp", env });
		await waitDone(id2);
		const o = getOutput(id2)!;
		check("exit listener: a throwing listener does not break exit handling", o.running === false && o.exitCode === 0 && o.stdout === "ok");

		setBackgroundExitListener(null);
		const { id: id3 } = spawnBackground("printf quiet", { cwd: "/tmp", env });
		await waitDone(id3);
		check("exit listener: unregistered → no fire, process still tracked", fired.length === 1 && getOutput(id3)?.exitCode === 0);
	}

	console.error(`\nsmoke-bg-process: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
