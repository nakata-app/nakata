#!/usr/bin/env bun

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "svelka-proof-concurrency-"));
const home = join(root, "home");
const hook = join(import.meta.dir, "../src/proof-chain/hook-runner.ts");
const count = 32;

function push(index: number): Promise<number | null> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["run", hook], {
			env: { ...process.env, HOME: home },
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.stdin.end(JSON.stringify({
			tool_name: "Write",
			tool_input: { file_path: join(root, `${index}.txt`) },
			tool_response: { content: "ok", isError: false },
			session_id: `session-${index}`,
			cwd: root,
		}));
		child.on("close", resolve);
	});
}

function recordIntent(index: number): Promise<number | null> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["run", hook, "--pre"], {
			env: { ...process.env, HOME: home },
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.stdin.end(JSON.stringify({
			tool_name: "Bash",
			tool_input: { command: `git -C ${root} commit -m parallel-${index}` },
			session_id: "same-session",
			cwd: root,
			model: "concurrency-model",
		}));
		child.on("close", resolve);
	});
}

try {
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["-c", "user.name=Svelka Test", "-c", "user.email=test@svelka.local", "commit", "--allow-empty", "-qm", "fixture"], { cwd: root });
	const statuses = await Promise.all(Array.from({ length: count }, (_, index) => push(index)));
	const state = JSON.parse(readFileSync(join(home, ".svelka", "proof-chain", "state.json"), "utf8"));
	const ok = statuses.every((status) => status === 0) &&
		state.totalOps === count && state.pendingOps.length === count;
	console.log(ok ? "1 passed, 0 failed" : `FAIL concurrent updates: exits=${statuses.join(",")} totalOps=${state.totalOps} pending=${state.pendingOps.length}\n0 passed, 1 failed`);
	const intentStatuses = await Promise.all(Array.from({ length: count }, (_, index) => recordIntent(index)));
	const intentState = JSON.parse(readFileSync(join(home, ".svelka", "proof-chain", "state.json"), "utf8"));
	const intentsOk = intentStatuses.every((status) => status === 0) &&
		intentState.commitIntents.length === count;
	console.log(intentsOk ? "1 passed, 0 failed" : `FAIL concurrent intents: exits=${intentStatuses.join(",")} intents=${intentState.commitIntents.length}\n0 passed, 1 failed`);
	process.exit(ok && intentsOk ? 0 : 1);
} finally {
	rmSync(root, { recursive: true, force: true });
}
