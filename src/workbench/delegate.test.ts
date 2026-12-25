import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { fstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCard, findCard, loadBoard, saveBoard } from "./board.ts";
import { createAndDelegate, delegateCard, finishCard, reconcileOrphans } from "./delegate.ts";

const dirs: string[] = [];
function makeProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "wb-delegate-"));
	mkdirSync(join(dir, ".svelka"), { recursive: true });
	dirs.push(dir);
	return dir;
}

interface FakeCall {
	args: string[];
	stdio?: unknown;
	child: ChildProcess;
}

/** Fake spawn returning an emitter the test drives manually. */
function makeFakeSpawn() {
	const calls: FakeCall[] = [];
	const spawnFn = ((_command: string, fileArgs: string[], opts?: { stdio?: unknown }) => {
		const child = new EventEmitter() as unknown as ChildProcess;
		Object.defineProperty(child, "pid", { value: 4242 });
		(child as unknown as { unref(): void }).unref = () => {};
		calls.push({ args: [_command, ...fileArgs], stdio: opts?.stdio, child });
		return child;
	}) as unknown as typeof spawn;
	return { spawnFn, calls };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("delegate", () => {
	test("delegation moves the card to agent and spawns exec+entry+-p without a shell", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "fix flaky test", body: "in src/auth" });
		const { spawnFn, calls } = makeFakeSpawn();
		const { card: updated } = delegateCard(cwd, board, card.id, {
			spawn: spawnFn,
			entry: "/repo/bin/svelka.ts",
			now: () => 1000,
		});
		expect(updated.column).toBe("agent");
		expect(updated.pid).toBe(4242);
		expect(updated.startedAt).toBe(1000);
		expect(calls).toHaveLength(1);
		const [command, entry, flag, prompt] = calls[0].args;
		expect(command).toBe(process.execPath);
		expect(entry).toBe("/repo/bin/svelka.ts");
		expect(flag).toBe("-p");
		expect(prompt).toContain("fix flaky test");
		expect(prompt).toContain("in src/auth");
	});

	test("exit code 0 → review + success; non-zero → backlog + failed", () => {
		const cwd = makeProject();
		let board = loadBoard(cwd);
		const card = createCard(board, { title: "task" });
		delegateCard(cwd, board, card.id, { spawn: makeFakeSpawn().spawnFn });

		finishCard(cwd, card.id, 0, null);
		board = loadBoard(cwd);
		let done = findCard(board, card.id)!;
		expect(done.column).toBe("review");
		expect(done.outcome).toBe("success");
		expect(done.exitCode).toBe(0);

		// Re-delegate after completion is allowed; this time it fails.
		delegateCard(cwd, loadBoard(cwd), card.id, { spawn: makeFakeSpawn().spawnFn });
		finishCard(cwd, card.id, 1, null);
		board = loadBoard(cwd);
		done = findCard(board, card.id)!;
		expect(done.column).toBe("backlog");
		expect(done.outcome).toBe("failed");
		expect(done.exitCode).toBe(1);
	});

	test("double delegation while running is rejected", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "once only" });
		delegateCard(cwd, board, card.id, { spawn: makeFakeSpawn().spawnFn });
		expect(() => delegateCard(cwd, loadBoard(cwd), card.id, { spawn: makeFakeSpawn().spawnFn })).toThrow(
			"already delegated",
		);
	});

	test("spawn failure rolls the card back to backlog", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "will fail to spawn" });
		const boom = (() => {
			throw new Error("ENOENT simulated");
		}) as unknown as typeof spawn;
		expect(() => delegateCard(cwd, board, card.id, { spawn: boom })).toThrow("failed to start agent");
		const reloaded = loadBoard(cwd);
		expect(findCard(reloaded, card.id)?.column).toBe("backlog");
		expect(findCard(reloaded, card.id)?.pid).toBeUndefined();
	});

	test("reconcileOrphans keeps live agents and parks dead ones as unknown", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const alive = createCard(board, { title: "alive elsewhere" });
		const dead = createCard(board, { title: "dead process" });
		for (const [card, pid] of [
			[alive, 111],
			[dead, 222],
		] as const) {
			card.column = "agent";
			card.pid = pid;
		}
		saveBoard(cwd, board);

		const changed = reconcileOrphans(cwd, (pid) => pid === 111);
		expect(changed).toBe(1);

		const reloaded = loadBoard(cwd);
		expect(findCard(reloaded, alive.id)?.column).toBe("agent");
		const parkedCard = findCard(reloaded, dead.id)!;
		expect(parkedCard.column).toBe("review");
		expect(parkedCard.outcome).toBe("unknown");
		expect(parkedCard.outputTail).toContain("outcome unknown");
		expect(parkedCard.pid).toBeUndefined();
	});

	test("createAndDelegate wires the whole flow", () => {
		const cwd = makeProject();
		const card = createAndDelegate(
			cwd,
			{ title: "quick task" },
			{ spawn: makeFakeSpawn().spawnFn },
		);
		expect(card.column).toBe("agent");
		expect(loadBoard(cwd).cards).toHaveLength(1);
	});

	test("closes the parent log file descriptor after spawn and on spawn failure", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const okCard = createCard(board, { title: "fd cleanup ok" });
		const { spawnFn, calls } = makeFakeSpawn();
		delegateCard(cwd, board, okCard.id, { spawn: spawnFn });
		const okStdio = calls[0]?.stdio as [unknown, unknown, unknown];
		expect(typeof okStdio[1]).toBe("number");
		expect(() => fstatSync(okStdio[1] as number)).toThrow();

		const failCard = createCard(board, { title: "fd cleanup throw" });
		let leakedFd: unknown;
		const boom = ((_cmd: string, _args: string[], opts?: { stdio?: [unknown, unknown, unknown] }) => {
			leakedFd = opts?.stdio?.[1];
			throw new Error("spawn failed");
		}) as unknown as typeof spawn;
		expect(() => delegateCard(cwd, board, failCard.id, { spawn: boom })).toThrow(
			"failed to start agent",
		);
		expect(typeof leakedFd).toBe("number");
		expect(() => fstatSync(leakedFd as number)).toThrow();
	});

	test("async child error event moves card back to backlog without unhandled crash", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "async error" });
		const { spawnFn, calls } = makeFakeSpawn();
		delegateCard(cwd, board, card.id, { spawn: spawnFn });
		calls[0]!.child.emit("error", new Error("ENOENT"));
		const reloaded = findCard(loadBoard(cwd), card.id)!;
		expect(reloaded.column).toBe("backlog");
		expect(reloaded.outcome).toBe("failed");
		expect(reloaded.pid).toBeUndefined();
	});

	test("async spawn error after the no-pid rollback does not crash with an unlistened error event", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "no pid then error" });
		let child: EventEmitter | undefined;
		const spawnFn = (() => {
			child = new EventEmitter();
			(child as unknown as { unref(): void }).unref = () => {};
			return child as unknown as ChildProcess;
		}) as unknown as typeof spawn;
		expect(() => delegateCard(cwd, board, card.id, { spawn: spawnFn })).toThrow("failed to start agent");
		expect(() => child!.emit("error", new Error("ENOENT"))).not.toThrow();
		const reloaded = findCard(loadBoard(cwd), card.id)!;
		expect(reloaded.column).toBe("backlog");
		expect(reloaded.pid).toBeUndefined();
	});
});
