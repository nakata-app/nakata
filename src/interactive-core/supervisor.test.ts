import { expect, test } from "bun:test";
import {
	superviseInteractiveWorker,
	type WorkerLaunch,
} from "./supervisor.ts";

test("a normal worker exit is returned without restarting", async () => {
	const launches: WorkerLaunch[] = [];
	const result = await superviseInteractiveWorker({
		sessionId: "session-282",
		argv: ["--full", "--permission-mode", "default"],
		maxRestarts: 2,
		spawnWorker: launch => {
			launches.push(launch);
			return {
				pid: 42,
				exited: Promise.resolve({ code: 0, signal: null }),
				kill: () => {},
			};
		},
	});

	expect(launches).toEqual([
		{
			sessionId: "session-282",
			argv: ["--full", "--permission-mode", "default"],
			attempt: 0,
		},
	]);
	expect(result).toEqual({ code: 0, signal: null, attempts: 1 });
});

test("an abnormal worker exit restarts with the same session", async () => {
	const launches: WorkerLaunch[] = [];
	const exits = [
		{ code: 137, signal: "SIGKILL" },
		{ code: 0, signal: null },
	];
	const result = await superviseInteractiveWorker({
		sessionId: "session-282",
		argv: ["--continue", "--full"],
		maxRestarts: 2,
		spawnWorker: launch => {
			launches.push(launch);
			return {
				pid: 100 + launch.attempt,
				exited: Promise.resolve(exits[launch.attempt]!),
				kill: () => {},
			};
		},
	});

	expect(launches.map(launch => [launch.sessionId, launch.attempt])).toEqual([
		["session-282", 0],
		["session-282", 1],
	]);
	expect(result).toEqual({ code: 0, signal: null, attempts: 2 });
});

test("worker start and exit are recorded without payload content", async () => {
	const records: unknown[] = [];
	const times = [1_000, 1_001];
	await superviseInteractiveWorker({
		sessionId: "session-282",
		argv: ["--full"],
		maxRestarts: 0,
		now: () => times.shift()!,
		record: event => records.push(event),
		spawnWorker: () => ({
			pid: 77,
			exited: Promise.resolve({ code: 0, signal: null }),
			kill: () => {},
		}),
	});

	expect(records).toEqual([
		{
			type: "worker_start",
			at: 1_000,
			sessionId: "session-282",
			attempt: 0,
			pid: 77,
		},
		{
			type: "worker_exit",
			at: 1_001,
			sessionId: "session-282",
			attempt: 0,
			pid: 77,
			code: 0,
			signal: null,
		},
	]);
});

test("an abort stops the active worker and suppresses restart", async () => {
	const controller = new AbortController();
	const killedWith: NodeJS.Signals[] = [];
	let resolveExit!: (exit: { code: number | null; signal: string | null }) => void;
	const running = superviseInteractiveWorker({
		sessionId: "session-282",
		argv: ["--full"],
		maxRestarts: 2,
		signal: controller.signal,
		spawnWorker: () => ({
			pid: 88,
			exited: new Promise(resolve => {
				resolveExit = resolve;
			}),
			kill: signal => killedWith.push(signal ?? "SIGTERM"),
		}),
	});
	await Promise.resolve();

	controller.abort("SIGTERM");
	resolveExit({ code: 143, signal: "SIGTERM" });
	const result = await running;

	expect(killedWith).toEqual(["SIGTERM"]);
	expect(result).toEqual({ code: 143, signal: "SIGTERM", attempts: 1 });
});
