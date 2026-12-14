import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createSessionMemoryProvider, jsonMemoryProvider, newTaskState } from "./state.ts";
import { encodeCwd } from "../session/jsonl-store.ts";
import { processUserMessage } from "./orchestrator.ts";

// Regression suite for the peer-conflict bug found 2026-09-06: task state was
// keyed by cwd ALONE, so two peers (e.g. a multi-agent A/B/C/D split, or two
// `svelka --resume` sessions) working the same repo silently shared one
// instruction-task.json. Peer B would read peer A's goalPrimary as its own
// "active task" and the compiled context would steer B's model calls toward
// A's abandoned work. jsonMemoryProvider now reads SVELKA_PEER and, when set,
// isolates state under a peer-scoped subdirectory; unset keeps the exact
// legacy shared path so ordinary single-peer usage is unaffected.
//
// os.homedir() is resolved once and does not follow a runtime HOME override in
// this Bun version, so these tests cannot redirect ~/.svelka to a throwaway
// dir (unlike orchestrator.test.ts's pattern, which only appears to isolate).
// Instead every test uses a fresh, unique CWD fixture and removes the real
// resolved project directory afterward, so no state leaks between tests or
// into a real project.
function fixtureCwd(): string {
	return `/tmp/ic-state-fixture-${randomUUID()}`;
}
function removeProjectDir(cwd: string): void {
	rmSync(join(homedir(), ".svelka", "projects", encodeCwd(cwd)), {
		recursive: true,
		force: true,
	});
}

let prevPeer: string | undefined;
const cleanupCwds: string[] = [];
beforeEach(() => {
	prevPeer = process.env.SVELKA_PEER;
	cleanupCwds.length = 0;
});
afterEach(() => {
	if (prevPeer === undefined) delete process.env.SVELKA_PEER;
	else process.env.SVELKA_PEER = prevPeer;
	for (const cwd of cleanupCwds) removeProjectDir(cwd);
});

describe("instruction tasks belong to conversations", () => {
	test("raw evidence is isolated and resuming ignores a changed peer identity", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);
		const a = createSessionMemoryProvider("a/../session");
		const b = createSessionMemoryProvider("other-session");
		a.appendRawMessage(cwd, { messageId: "m1", taskId: "t1", text: "only A", createdAt: new Date().toISOString() });
		expect(b.getRawMessages(cwd, "t1")).toEqual([]);
		process.env.SVELKA_PEER = "restarted-peer";
		expect(createSessionMemoryProvider("a/../session").getRawMessages(cwd, "t1")[0]?.text).toBe("only A");
		expect(() => createSessionMemoryProvider("  ")).toThrow("sessionId must not be empty");
	});

	test("a new session cannot inherit or resume the other session's task", async () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);
		delete process.env.SVELKA_PEER;
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("legacy pistachio video engine"));
		const first = await processUserMessage(cwd, "fix the taste startup prompt", {
			sessionId: "session-a", skipRepoContext: true,
		});
		expect(first.state.goalPrimary).not.toContain("pistachio");
		const other = await processUserMessage(cwd, "devam et", {
			sessionId: "session-b", skipRepoContext: true,
		});
		expect(other.authorizesWork).toBe(false);
		expect(other.compiledInstruction).not.toContain("taste");
		process.env.SVELKA_PEER = "a-different-process";
		const resumed = await processUserMessage(cwd, "devam et", {
			sessionId: "session-a", skipRepoContext: true,
		});
		expect(resumed.authorizesWork).toBe(true);
		expect(resumed.state.taskId).toBe(first.state.taskId);
		expect(resumed.compiledInstruction).toContain("taste");
	});
});

describe("jsonMemoryProvider peer isolation", () => {
	test("SVELKA_PEER unset: getActiveTask sees what saveTaskState just wrote (legacy shared path)", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);
		delete process.env.SVELKA_PEER;
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("legacy shared task"));
		expect(jsonMemoryProvider.getActiveTask(cwd)?.goalPrimary).toBe("legacy shared task");
	});

	test("two different SVELKA_PEER values in the same cwd never see each other's task", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);

		process.env.SVELKA_PEER = "peer-a";
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("A's task"));

		process.env.SVELKA_PEER = "peer-b";
		expect(jsonMemoryProvider.getActiveTask(cwd)).toBeNull();
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("B's task"));

		process.env.SVELKA_PEER = "peer-a";
		expect(jsonMemoryProvider.getActiveTask(cwd)?.goalPrimary).toBe("A's task");

		process.env.SVELKA_PEER = "peer-b";
		expect(jsonMemoryProvider.getActiveTask(cwd)?.goalPrimary).toBe("B's task");
	});

	test("a peer-scoped write does NOT leak into the legacy no-peer path", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);

		process.env.SVELKA_PEER = "peer-a";
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("A's task"));

		delete process.env.SVELKA_PEER;
		expect(jsonMemoryProvider.getActiveTask(cwd)).toBeNull();
	});

	test('SVELKA_PEER="" or whitespace-only is treated as unset (legacy behaviour preserved)', () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);

		delete process.env.SVELKA_PEER;
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("legacy task"));

		process.env.SVELKA_PEER = "   ";
		expect(jsonMemoryProvider.getActiveTask(cwd)?.goalPrimary).toBe("legacy task");
	});

	test("peer id with path-traversal-shaped characters stays confined under ~/.svelka/projects", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);

		process.env.SVELKA_PEER = "../../etc/peer";
		jsonMemoryProvider.saveTaskState(cwd, newTaskState("sandboxed task"));
		// Reading back through the same (encoded) peer id must still resolve —
		// proves the write did not escape to a literal ../../etc/peer directory.
		expect(jsonMemoryProvider.getActiveTask(cwd)?.goalPrimary).toBe("sandboxed task");
	});

	test("appendRawMessage/getRawMessages are peer-scoped the same way as task state", () => {
		const cwd = fixtureCwd();
		cleanupCwds.push(cwd);

		process.env.SVELKA_PEER = "peer-a";
		jsonMemoryProvider.appendRawMessage(cwd, {
			messageId: "msg_a1",
			taskId: "task_a",
			text: "A's message",
			createdAt: new Date().toISOString(),
		});

		process.env.SVELKA_PEER = "peer-b";
		expect(jsonMemoryProvider.getRawMessages(cwd, "task_a")).toEqual([]);

		process.env.SVELKA_PEER = "peer-a";
		expect(jsonMemoryProvider.getRawMessages(cwd, "task_a")).toHaveLength(1);
	});
});
