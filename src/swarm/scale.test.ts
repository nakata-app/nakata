import { describe, expect, test as bunTest } from "bun:test";

// Scale cases schedule 50-200 logical agents and persist a run store. Under
// the full parallel suite on a loaded machine they legitimately exceed bun's
// 5s default (observed 2026-10-02), while their assertions are about counts,
// capped concurrency and parallelism, not raw speed. Give them a real budget.
const SCALE_TIMEOUT_MS = 60_000;
const test = (name: string, fn: () => void | Promise<unknown>) =>
	bunTest(name, fn, SCALE_TIMEOUT_MS);
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { swarmStartTool, MAX_SWARM_TASKS } from "../tools/swarm.ts";
import { swarmCancelTool } from "../tools/swarm-control.ts";
import { startSwarm, swarmStatus, waitForSwarmNotifications } from "./runtime.ts";
import type { ToolContext } from "../tools/types.ts";

const mkTasks = (n: number) =>
	Array.from({ length: n }, (_, i) => ({
		title: `task ${i}`,
		prompt: `Inspect part ${i}`,
		success: "Report evidence",
		readOnly: true,
	}));

function context(session = `scale-${Math.random().toString(36).slice(2)}`): ToolContext {
	return { cwd: mkdtempSync(join(tmpdir(), "svelka-scale-")), env: {}, readFileState: new Map(), swarmSessionId: session };
}

const REPORT = `SVELKA_EVIDENCE: ${JSON.stringify({ summary: "Scheduling fixture completed", claims: [{ claim: "Fixture returned", evidence: ["deterministic scheduler fixture"] }], verification: ["scripted worker return"], uncertainties: [] })}`;

function instant(ctx: ToolContext, content = REPORT) {
	ctx.spawnAgent = async () => ({ content });
}

function delayed(ctx: ToolContext, ms: number, track?: { live: number; peak: number }) {
	ctx.spawnAgent = async () => {
		if (track) track.peak = Math.max(track.peak, ++track.live);
		await Bun.sleep(ms);
		if (track) track.live--;
		return { content: REPORT };
	};
}

async function finish(ctx: ToolContext, id: string) {
	let guard = 0;
	while (swarmStatus(ctx.cwd, ctx.swarmSessionId!, id).status === "running") {
		if (++guard > 500) throw new Error("swarm did not settle");
		await waitForSwarmNotifications(ctx.cwd, ctx.swarmSessionId!);
	}
	return swarmStatus(ctx.cwd, ctx.swarmSessionId!, id);
}

function withConcurrency<T>(n: string, fn: () => Promise<T>): Promise<T> {
	const prev = process.env.SVELKA_SWARM_CONCURRENCY;
	const prevNakata = process.env.NAKATA_SWARM_CONCURRENCY;
	const prevMax = process.env.NAKATA_SWARM_MAX_CONCURRENCY;
	const prevSvelkaMax = process.env.SVELKA_SWARM_MAX_CONCURRENCY;
	process.env.SVELKA_SWARM_CONCURRENCY = n;
	process.env.NAKATA_SWARM_CONCURRENCY = n;
	delete process.env.NAKATA_SWARM_MAX_CONCURRENCY;
	delete process.env.SVELKA_SWARM_MAX_CONCURRENCY;
	return fn().finally(() => {
		if (prev === undefined) delete process.env.SVELKA_SWARM_CONCURRENCY;
		else process.env.SVELKA_SWARM_CONCURRENCY = prev;
		if (prevNakata === undefined) delete process.env.NAKATA_SWARM_CONCURRENCY;
		else process.env.NAKATA_SWARM_CONCURRENCY = prevNakata;
		if (prevMax === undefined) delete process.env.NAKATA_SWARM_MAX_CONCURRENCY;
		else process.env.NAKATA_SWARM_MAX_CONCURRENCY = prevMax;
		if (prevSvelkaMax === undefined) delete process.env.SVELKA_SWARM_MAX_CONCURRENCY;
		else process.env.SVELKA_SWARM_MAX_CONCURRENCY = prevSvelkaMax;
	});
}

describe("swarm scale: 1/5/20/50/100/200 logical agents", () => {
	test("task count contract: singleton and over-limit rejected; 200 queued tasks accepted", async () => {
		const ctx = context();
		instant(ctx);
		try {
			expect(MAX_SWARM_TASKS).toBe(1000);
			expect((await swarmStartTool.execute({ tasks: mkTasks(1) }, ctx)).isError).toBe(true);
			expect((await swarmStartTool.execute({ tasks: mkTasks(MAX_SWARM_TASKS + 1) }, ctx)).isError).toBe(true);
			const ok = await swarmStartTool.execute({ tasks: mkTasks(200) }, ctx);
			expect(ok.isError).not.toBe(true);
			const id = JSON.parse(ok.content).runId as string;
			const done = await finish(ctx, id);
			expect(done.status).toBe("completed");
			expect(done.counts.total).toBe(200);
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});

	for (const n of [5, 20, 50]) {
		test(`drains ${n} agents, all done`, async () => {
			const ctx = context();
			instant(ctx);
			try {
				const id = startSwarm(ctx, mkTasks(n).map((t) => ({ ...t, readOnly: true })));
				const done = await finish(ctx, id);
				expect(done.status).toBe("completed");
				expect(done.counts).toMatchObject({ total: n, done: n, failed: 0, cancelled: 0 });
			} finally {
				rmSync(ctx.cwd, { recursive: true, force: true });
			}
		});
	}

	test("100 agents drain with bounded status payload", async () => {
		const ctx = context();
		instant(ctx);
		try {
			const id = startSwarm(ctx, mkTasks(100).map((t) => ({ ...t, readOnly: true })));
			const done = await finish(ctx, id);
			expect(done.status).toBe("completed");
			expect(done.counts.total).toBe(100);
			expect(done.tasks.length).toBeLessThanOrEqual(50);
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});

	test("bounded concurrency: 60 x 50ms at limit 20 stays parallel but capped", async () => {
		const ctx = context();
		const track = { live: 0, peak: 0 };
		delayed(ctx, 50, track);
		try {
			await withConcurrency("20", async () => {
				const t0 = Date.now();
				const id = startSwarm(ctx, mkTasks(60).map((t) => ({ ...t, readOnly: true })));
				const done = await finish(ctx, id);
				const ms = Date.now() - t0;
				expect(done.status).toBe("completed");
				expect(done.metrics.concurrencyLimit).toBe(20);
				expect(done.metrics.peakConcurrency).toBeLessThanOrEqual(20);
				expect(done.metrics.peakConcurrency).toBeGreaterThan(1);
				console.error(`scale: 60x50ms at concurrency 20 took ${ms}ms (serial would be 3000ms, peak ${done.metrics.peakConcurrency})`);
			});
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});

	test("cancellation at scale settles terminal and stays idempotent", async () => {
		const ctx = context();
		delayed(ctx, 200);
		try {
			const started = await swarmStartTool.execute({ tasks: mkTasks(100) }, ctx);
			const id = JSON.parse(started.content).runId as string;
			await Bun.sleep(100);
			const first = await swarmCancelTool.execute({ runId: id }, ctx);
			expect(first.isError).not.toBe(true);
			const done = await finish(ctx, id);
			expect(["cancelled", "completed"]).toContain(done.status);
			if (done.status === "cancelled") {
				expect(done.counts.cancelled).toBeGreaterThan(0);
				const again = await swarmCancelTool.execute({ runId: id }, ctx);
				expect(again.isError).not.toBe(true);
			}
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});

	test("persistence: run store survives completion and reopens", async () => {
		const ctx = context();
		instant(ctx);
		try {
			const id = startSwarm(ctx, mkTasks(5).map((t) => ({ ...t, readOnly: true })));
			await finish(ctx, id);
			const reopened = swarmStatus(ctx.cwd, ctx.swarmSessionId!, id);
			expect(reopened.status).toBe("completed");
			expect(reopened.counts.done).toBe(5);
			expect(existsSync(join(ctx.cwd, ".nakata", "swarm"))).toBe(true);
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});

	test("parent/swarm overlap: dispatch returns while workers run", async () => {
		const ctx = context();
		const WORKER_MS = 1000;
		delayed(ctx, WORKER_MS);
		try {
			const t0 = Date.now();
			const id = startSwarm(ctx, mkTasks(10).map((t) => ({ ...t, readOnly: true })));
			const dispatchMs = Date.now() - t0;
			// Dispatch must return long before the workers finish: blocking until the
			// swarm drained would cost >= WORKER_MS. The bound is relative to the
			// worker delay so a CPU-starved box (other peers running suites) slows the
			// run without breaking the invariant — the old fixed `<150ms` bound did.
			expect(dispatchMs).toBeLessThan(WORKER_MS);
			// Parent does independent work while the swarm runs: the session is live
			// immediately after dispatch. No `Bun.sleep` that a stalled event loop
			// could overshoot past the worker delay.
			expect(swarmStatus(ctx.cwd, ctx.swarmSessionId!, id).status).toBe("running");
			const done = await finish(ctx, id);
			expect(done.status).toBe("completed");
		} finally {
			rmSync(ctx.cwd, { recursive: true, force: true });
		}
	});
});
