import { expect, test } from "bun:test";
import { bashOutputTool } from "./bash-output.ts";
import { kill, spawnBackground } from "./bg-process.ts";
import type { ToolContext } from "./types.ts";

const ctx = (): ToolContext => ({ cwd: "/tmp", env: {} } as ToolContext);

test("BashOutput waits inside one tool call until a short background process exits", async () => {
	const { id } = spawnBackground("sleep 0.35; echo BG_OK", { cwd: "/tmp", env: {} });
	const started = performance.now();
	const result = await bashOutputTool.execute({ bash_id: id, wait_seconds: 2 }, ctx());
	const elapsed = performance.now() - started;

	expect(elapsed).toBeGreaterThan(250);
	expect(elapsed).toBeLessThan(1800);
	expect(result.isError).not.toBe(true);
	expect(result.content).toContain("Status: exited (code 0)");
	expect(result.content).toContain("BG_OK");
});

test("BashOutput supports an explicit immediate status check", async () => {
	const { id } = spawnBackground("sleep 2; echo LATE", { cwd: "/tmp", env: {} });
	const started = performance.now();
	const result = await bashOutputTool.execute({ bash_id: id, wait_seconds: 0 }, ctx());
	const elapsed = performance.now() - started;

	expect(elapsed).toBeLessThan(500);
	expect(result.content).toContain("Status: running");
	kill(id);
});


test("BashOutput defaults to nonblocking while a build is running", async () => {
	const { id } = spawnBackground("sleep 2; echo FINISHED", { cwd: "/tmp", env: {} });
	try {
		const started = performance.now();
		const result = await bashOutputTool.execute({ bash_id: id }, ctx());
		expect(performance.now() - started).toBeLessThan(500);
		expect(result.content).toContain("Status: running");
		expect(result.content).toContain("DO NOT repeatedly poll");
		expect(result.content).toMatch(/running in background for \d+s/);
	} finally { kill(id); }
});

test("queued user steering preempts explicit BashOutput wait without killing process", async () => {
	const { id } = spawnBackground("sleep 2; echo FINISHED", { cwd: "/tmp", env: {} });
	const steering = new AbortController();
	try {
		setTimeout(() => steering.abort(), 120);
		const started = performance.now();
		const result = await bashOutputTool.execute(
			{ bash_id: id, wait_seconds: 10 },
			{ ...ctx(), steeringSignal: steering.signal },
		);
		expect(performance.now() - started).toBeLessThan(900);
		expect(result.content).toContain("Status: running");
		const followup = await bashOutputTool.execute({ bash_id: id }, ctx());
		expect(followup.content).toContain("Status: running");
	} finally { kill(id); }
});

test("repeat wait wakes on new output, preserves explicit zero and releases on steering", async () => {
	const { backgroundWait } = await import("./background-wait.ts");
	const { id } = spawnBackground("sleep 0.45; printf ready; sleep 5", ctx());
	const steering = new AbortController();
	const scope: NonNullable<ReturnType<typeof backgroundWait.getStore>> = {
		steering: steering.signal, remember: snapshot => { scope.previous = snapshot; },
	};
	const status = (input = {}) => backgroundWait.run(scope, () =>
		bashOutputTool.execute({ bash_id: id, ...input }, ctx()));
	try {
		expect((await status()).content).toContain("cursor: 0:0");
		expect((await status({ wait_seconds: 0 })).content).toContain("cursor: 0:0");
		const output = await status();
		expect(output.content).toContain("ready");
		expect(output.content).toContain("Status: running");
		const started = performance.now();
		setTimeout(() => steering.abort(), 60);
		const interrupted = await status({ since: "5:0" });
		expect(performance.now() - started).toBeGreaterThan(30);
		expect(performance.now() - started).toBeLessThan(700);
		expect(interrupted.content).toContain("Status: running");
		expect(interrupted.content).not.toContain("ready");
	} finally { kill(id); }
}, 3000);

test("deadline and concurrent explicit waiters do not steal exit notifications", async () => {
	const { backgroundWait } = await import("./background-wait.ts");
	const { id } = spawnBackground("sleep 0.4; echo finished", ctx());
	const deadline = new AbortController();
	const wait = () => bashOutputTool.execute({ bash_id: id, wait_seconds: 2 }, ctx());
	try {
		const first = backgroundWait.run({ signal: deadline.signal }, wait);
		const others = [wait(), wait()];
		deadline.abort();
		expect((await first).content).toContain("Status: running");
		for (const r of await Promise.all(others)) expect(r.content).toContain("finished");
	} finally { kill(id); }
});
