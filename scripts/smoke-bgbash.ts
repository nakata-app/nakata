#!/usr/bin/env bun

// Smoke test: background bash (Bash run_in_background + BashOutput + KillBash and
// the bg-process registry, Fire-5), previously untested. Uses a poll-until-ready
// loop (not a fixed sleep) so it is reliable despite async output accumulation.

import { bashTool } from "../src/tools/bash.ts";
import { bashOutputTool } from "../src/tools/bash-output.ts";
import { killBashTool } from "../src/tools/kill-bash.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

// bg processes inherit ctx.env directly (not merged with process.env), so give
// them a PATH for external commands (sleep); echo is a shell builtin regardless.
const ctx: ToolContext = { cwd: "/tmp", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, readFileState: new Map() };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function out(id: string): Promise<{ c: string; err: boolean }> {
	const r = await bashOutputTool.execute({ bash_id: id }, ctx);
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}
async function startBg(command: string): Promise<string> {
	const r = await bashTool.execute({ command, run_in_background: true }, ctx);
	const c = typeof r.content === "string" ? r.content : "";
	return c.match(/bash_id="([^"]+)"/)?.[1] ?? "";
}

async function main(): Promise<void> {
	// ── input guards ───────────────────────────────────────────────────────────
	check("BashOutput requires bash_id", Boolean((await bashOutputTool.execute({}, ctx)).isError));
	check("BashOutput on an unknown id errors", (await out("no-such-id")).err);
	check("KillBash requires bash_id", Boolean((await killBashTool.execute({}, ctx)).isError));
	check("KillBash on an unknown id errors", Boolean((await killBashTool.execute({ bash_id: "no-such-id" }, ctx)).isError));
	{
		const r = await killBashTool.execute({ bash_id: "no-such-id", signal: "SIGBOGUS" }, ctx);
		const c = typeof r.content === "string" ? r.content : "";
		check("KillBash rejects an invalid signal", Boolean(r.isError) && c.includes("Invalid signal"));
	}

	// ── spawn + capture output ─────────────────────────────────────────────────
	{
		const id = await startBg("echo BG_MARKER_77");
		check("Bash run_in_background returns an id", id.length > 0);
		let captured = "";
		for (let i = 0; i < 30; i++) {
			const { c } = await out(id);
			captured = c;
			// poll with since=0 returns cumulative output, so wait until the marker is
			// present AND the process has been registered as exited (echo exits at once)
			if (c.includes("BG_MARKER_77") && c.includes("exited")) break;
			await sleep(80);
		}
		check("BashOutput captures a finished bg process's output", captured.includes("BG_MARKER_77"));
		check("BashOutput reports the exited status", captured.includes("exited"));
	}

	// ── incremental cursor must not drop later output (regression) ───────────────
	{
		// stdout gets "OUTOUTOUTOUT", then ~0.4s later a write that (via exec 2>&1)
		// also lands on the merged stdout. A single shared cursor (max of the two
		// stream lengths) dropped a stream's later output once the other raced ahead;
		// independent per-stream cursors keep it. Poll-until-ready (no fixed sleep).
		const id = await startBg(
			"printf 'OUTOUTOUTOUT'; sleep 0.4; printf 'LATEERR' >&2; sleep 0.05",
		);
		let firstCursor = "0";
		for (let i = 0; i < 40; i++) {
			const r = await bashOutputTool.execute({ bash_id: id, wait_seconds: 0 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			const m = c.match(/cursor: (\S+)/);
			if (c.includes("OUTOUTOUTOUT") && m) {
				firstCursor = m[1];
				break;
			}
			await sleep(50);
		}
		let gotLateErr = false;
		for (let i = 0; i < 40; i++) {
			const r = await bashOutputTool.execute(
				{ bash_id: id, since: firstCursor, wait_seconds: 0 },
				ctx,
			);
			const c = typeof r.content === "string" ? r.content : "";
			if (c.includes("LATEERR")) {
				gotLateErr = true;
				break;
			}
			await sleep(50);
		}
		check(
			"incremental cursor does not drop the later output stream",
			gotLateErr,
		);
	}

	// ── stderr is merged into stdout in execution order (exec 2>&1) ──────────────
	{
		// With separate pipes, `printf AAA; printf BBB >&2; printf CCC` captured
		// stdout="AAACCC" and stderr="BBB", the cross-stream order (BBB between AAA
		// and CCC) was lost. The exec 2>&1 merge routes both to one fd, so the bytes
		// land interleaved in execution order: "AAABBBCCC". Pre-fix this fails.
		const id = await startBg("printf AAA; printf BBB >&2; printf CCC");
		let merged = "";
		for (let i = 0; i < 40; i++) {
			const { c } = await out(id);
			merged = c;
			if (c.includes("AAABBBCCC")) break;
			if (c.includes("exited")) break; // finished; no more output coming
			await sleep(50);
		}
		check(
			"background stderr merges into stdout in execution order",
			merged.includes("AAABBBCCC"),
		);
	}

	// ── kill a long-running process ────────────────────────────────────────────
	{
		const id = await startBg("sleep 30");
		check("spawned a long-running bg process", id.length > 0);
		const k = await killBashTool.execute({ bash_id: id }, ctx);
		check("KillBash terminates a running bg process", !k.isError);
		// after the kill propagates, the process is no longer running
		let stopped = false;
		for (let i = 0; i < 25; i++) {
			const { c } = await out(id);
			if (!c.includes("Status: running")) {
				stopped = true;
				break;
			}
			await sleep(80);
		}
		check("a killed process is no longer reported as running", stopped);
		check(
			"a killed process is NOT mislabeled as a spawn error",
			!(await out(id)).c.includes("spawn error"),
		);
		// a second kill of the now-dead process errors
		check("re-killing a dead process errors", Boolean((await killBashTool.execute({ bash_id: id }, ctx)).isError));
	}

	// ── explicit signal: SIGKILL force-kills (case-insensitive input) ────────────
	{
		const id = await startBg("sleep 30");
		const k = await killBashTool.execute({ bash_id: id, signal: "sigkill" }, ctx);
		const kc = typeof k.content === "string" ? k.content : "";
		check(
			"KillBash accepts an explicit signal and normalizes case",
			!k.isError && kc.includes("SIGKILL"),
		);
		let stopped = false;
		for (let i = 0; i < 25; i++) {
			const { c } = await out(id);
			if (!c.includes("Status: running")) {
				stopped = true;
				break;
			}
			await sleep(80);
		}
		check("an explicit SIGKILL terminates the process", stopped);
	}

	console.error(`\nsmoke-bgbash: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
