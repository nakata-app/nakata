import { expect, test, spyOn } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { SwarmQueue } from "./queue.ts";
import { SwarmSupervisor } from "./supervisor.ts";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSwarm, resumeSwarm, swarmStatus, cancelSessionSwarms } from "./runtime.ts";
import type { ToolContext } from "../tools/types.ts";
import type { SpawnAgentArgs } from "../agent/subagent.ts";
import { observedFixtureEvidence } from "../agent/verification-test-fixture.ts";

test("bekleyen oturumun iptali başka oturumun yazmasını beklemez", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-cancel-slot-"));
	let finishWriter!: () => void;
	let writerStarted!: () => void;
	const started = new Promise<void>(resolve => { writerStarted = resolve; });
	const writer = new Promise<void>(resolve => { finishWriter = resolve; });
	let calls = 0;
	const task = { title: "iş", prompt: "iş", success: "bitti", readOnly: false };
	try {
		startSwarm({ cwd: dir, swarmSessionId: "a", spawnAgent: async () => {
			writerStarted(); await writer; return { content: "bitti" };
		} } as unknown as ToolContext, [task]);
		await started;
		startSwarm({ cwd: dir, swarmSessionId: "b", spawnAgent: async () => {
			calls++; return { content: "başlamamalı" };
		} } as unknown as ToolContext, [task]);
		const cancelled = await Promise.race([
			cancelSessionSwarms(dir, "b").then(() => true),
			Bun.sleep(100).then(() => false),
		]);
		expect(cancelled).toBe(true);
		expect(calls).toBe(0);
	} finally {
		finishWriter();
		await Promise.all([cancelSessionSwarms(dir, "a"), cancelSessionSwarms(dir, "b")]);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tamamlanan görev geç hata ile yeniden açılmaz", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const id = q.add("iş");
		q.claim("w");
		q.complete("w", id, "sonuç");
		q.fail("w", id, "geç hata");
		expect(q.stats()).toEqual({ pending: 0, running: 0, done: 1, failed: 0 });
	} finally { q.close(); }
});

test("16 ayrı süreç aynı atomik aktif görev sınırını paylaşır", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-cap-"));
	const db = join(dir, "queue.db");
	const q = new SwarmQueue(db);
	try {
		for (let i = 0; i < 32; i++) q.add(`iş-${i}`);
		const source = `import {SwarmQueue} from ${JSON.stringify(join(import.meta.dir, "queue.ts"))}; const q=new SwarmQueue(${JSON.stringify(db)}); console.log(JSON.stringify(q.claim(String(process.pid),3))); q.close();`;
		const children = Array.from({ length: 16 }, () => Bun.spawn([process.execPath, "-e", source], { stdout: "pipe", stderr: "pipe" }));
		const results = await Promise.all(children.map(async (child) => {
			const text = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			return JSON.parse(text);
		}));
		expect(results.filter(Boolean)).toHaveLength(3);
		expect(q.stats().running).toBe(3);
	} finally { q.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("supervisor logical 1000-slot budgetini OS process fan-outundan ayırır", () => {
	const bounded = new SwarmSupervisor({ dbPath: ":memory:", workerCount: 128, maxActiveTurns: 1000, quiet: true });
	bounded.shutdown();
	expect(() => new SwarmSupervisor({ dbPath: ":memory:", workerCount: 129, quiet: true })).toThrow("between 1 and 128");
	expect(() => new SwarmSupervisor({ dbPath: ":memory:", workerCount: 1, maxActiveTurns: 1001, quiet: true })).toThrow("between 1 and 1000");
});

test("supervisor art arda çöküşte yalnız üç kez yeniden başlatır", async () => {
	const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({ exited: Promise.resolve(1), kill() {} })) as unknown as typeof Bun.spawn);
	const supervisor = new SwarmSupervisor({ dbPath: ":memory:", workerCount: 1, quiet: true });
	try {
		supervisor.start();
		// Backoff is 250+500+1000ms, so the fourth spawn lands ~1.75s in. Poll
		// instead of sleeping a fixed 2300ms: under the loaded battery the
		// timers fire late and a fixed sleep asserts too early.
		const deadline = Date.now() + 15_000;
		while (spawn.mock.calls.length < 4 && Date.now() < deadline) {
			await Bun.sleep(25);
		}
		expect(spawn).toHaveBeenCalledTimes(4);
		// The cap is three restarts, so no fifth spawn may follow.
		await Bun.sleep(1_200);
		expect(spawn).toHaveBeenCalledTimes(4);
	} finally { supervisor.shutdown(); spawn.mockRestore(); }
});

test("supervisor normal çıkışı ve kapatılmış yeniden başlatmayı tekrarlamaz", async () => {
	const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({ exited: Promise.resolve(0), kill() {} })) as unknown as typeof Bun.spawn);
	const supervisor = new SwarmSupervisor({ dbPath: ":memory:", workerCount: 1, quiet: true });
	try {
		supervisor.start();
		await Bun.sleep(350);
		expect(spawn).toHaveBeenCalledTimes(1);
	} finally { supervisor.shutdown(); spawn.mockRestore(); }
});

test("gerçek swarm CLI --max-active-turns sınırını model süreçlerine uygular", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-live-cap-"));
	const db = join(dir, "tasks.db");
	const trace = join(dir, "trace.jsonl");
	const binary = join(dir, "nakata");
	writeFileSync(binary, `#!${process.execPath}\nimport {appendFileSync} from "node:fs"; if(process.argv.includes("--max-turns")) process.exit(9); const p=${JSON.stringify(trace)}; appendFileSync(p,JSON.stringify({kind:"start",pid:process.pid})+"\\n"); await Bun.sleep(300); appendFileSync(p,JSON.stringify({kind:"end",pid:process.pid})+"\\n"); console.log("doğrulanan sonuç");\n`);
	chmodSync(binary, 0o700);
	const q = new SwarmQueue(db);
	let child: ReturnType<typeof Bun.spawn> | undefined;
	try {
		for (let i = 0; i < 8; i++) q.add(`iş-${i}`);
		const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/nakata-swarm.ts"), "start", "--db", db, "--workers", "6", "--live", "--max-active-turns", "2", "--quiet"], {
			env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
		});
		child = proc;
		const output = await new Response(proc.stdout).text();
		expect(await child.exited).toBe(0);
		expect(JSON.parse(output.trim()).done).toBe(8);
		let active = 0;
		let peak = 0;
		for (const line of readFileSync(trace, "utf8").trim().split("\n")) {
			active += JSON.parse(line).kind === "start" ? 1 : -1;
			peak = Math.max(peak, active);
		}
		expect(active).toBe(0);
		expect(peak).toBe(2);
		expect(q.stats()).toEqual({ pending: 0, running: 0, done: 8, failed: 0 });
	} finally {
		if (child && child.exitCode === null) { child.kill(); await child.exited; }
		q.close();
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);

test("sweep son denemede gerçek başarısız sayısını döndürür", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const id = q.add("iş", "", 0, 1);
		q.claim("w");
		q.backdateClaim(id, Date.now() - 130_000);
		expect(q.sweep()).toEqual({ reclaimed: 1, failed: 1 });
		expect(q.stats().failed).toBe(1);
	} finally { q.close(); }
});

test("aktif görev sınırı tamamlanan işin yerini yeniden kullanır", () => {
	const q = new SwarmQueue(":memory:");
	try {
		for (let i = 0; i < 4; i++) q.add(`iş-${i}`);
		const first = q.claim("w1", 2)!;
		expect(q.claim("w2", 2)).not.toBeNull();
		expect(q.claim("w3", 2)).toBeNull();
		q.complete("w1", first.id, "bitti");
		expect(q.claim("w3", 2)).not.toBeNull();
		expect(q.stats().running).toBe(2);
	} finally { q.close(); }
});

test("swarm CLI runtime home altında fresh DB açar ve positional description kaybolmaz", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-cli-home-"));
	const runtimeHome = join(dir, "runtime-home");
	const db = join(runtimeHome, ".nakata", "taskboard.db");
	try {
		const proc = Bun.spawn(
			[process.execPath, join(import.meta.dir, "../../bin/nakata-swarm.ts"), "add", "başlık", "ayrıntı"],
			{
				env: { ...process.env, NAKATA_RUNTIME_HOME: runtimeHome, SVELKA_RUNTIME_HOME: undefined },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code).toBe(0);
		expect(stderr).toBe("");
		expect(JSON.parse(stdout).added).toBe(1);
		expect(existsSync(db)).toBe(true);
		const q = new SwarmQueue(db);
		try {
			expect(q.claim("reader")).toEqual({ id: 1, title: "başlık", description: "ayrıntı" });
		} finally {
			q.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("runtime uses adaptive fan-out without overlapping writers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-intelligence-runtime-"));
	let writers = 0;
	let writerPeak = 0;
	const task = { title: "write", prompt: "change one thing", success: "evidence", readOnly: false };
	try {
		const id = startSwarm({ cwd: dir, swarmSessionId: "adaptive", spawnAgent: async (args: SpawnAgentArgs) => {
			if (args.description?.startsWith("Verify:")) {
				return observedFixtureEvidence(args.verificationScope, dir);
			}
			writerPeak = Math.max(writerPeak, ++writers);
			await Bun.sleep(10);
			writers--;
			return { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["worker"]}],"verification":["worker"],"uncertainties":[]}' };
		} } as unknown as ToolContext, Array.from({ length: 6 }, (_, i) => ({ ...task, title: `write-${i}` })));
		while (true) {
			const status = (await import("./runtime.ts")).swarmStatus(dir, "adaptive", id);
			if (status.status !== "running") {
				expect(status.status).toBe("completed");
				expect(status.intelligence?.workerCount).toBeLessThanOrEqual(3);
				break;
			}
			await Bun.sleep(5);
		}
		expect(writerPeak).toBe(1);
	} finally {
		await cancelSessionSwarms(dir, "adaptive");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runtime never exceeds the intelligence planner worker budget", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-planner-admission-"));
	let activeCalls = 0;
	let peak = 0;
	try {
		const id = startSwarm({ cwd: dir, swarmSessionId: "planner-cap", spawnAgent: async () => {
			peak = Math.max(peak, ++activeCalls);
			await Bun.sleep(20);
			activeCalls--;
			return { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["read"]}],"verification":["read"],"uncertainties":[]}' };
		} } as unknown as ToolContext, Array.from({ length: 3 }, (_, i) => ({ title: `read-${i}`, prompt: "read", success: "evidence", readOnly: true })));
		while (swarmStatus(dir, "planner-cap", id).status === "running") await Bun.sleep(5);
		expect(peak).toBeLessThanOrEqual(3);
	} finally {
		await cancelSessionSwarms(dir, "planner-cap");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("exact independent duplicate work is suppressed before execution", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-dedupe-"));
	let calls = 0;
	const task = { title: "inspect", prompt: "read one thing", success: "evidence", readOnly: true };
	try {
		const id = startSwarm({ cwd: dir, swarmSessionId: "dedupe", spawnAgent: async () => {
			calls++;
			return { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["read"]}],"verification":["read"],"uncertainties":[]}' };
		} } as unknown as ToolContext, [task, task, task]);
		while ((await import("./runtime.ts")).swarmStatus(dir, "dedupe", id).status === "running") await Bun.sleep(5);
		const status = (await import("./runtime.ts")).swarmStatus(dir, "dedupe", id);
		expect(status.tasks).toHaveLength(1);
		expect(calls).toBe(1);
	} finally {
		await cancelSessionSwarms(dir, "dedupe");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("failed independent verifier fails the swarm run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-verifier-fail-"));
	try {
		const id = startSwarm({ cwd: dir, swarmSessionId: "verify-fail", spawnAgent: async (args: SpawnAgentArgs) => args.description?.startsWith("Verify:")
			? { content: 'no\\nSVELKA_EVIDENCE: {"summary":"regression found","claims":[{"claim":"broken","evidence":["test failure"]}],"verification":["test"],"uncertainties":[],"verdict":"fail"}' }
			: { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"patched","evidence":["edit"]}],"verification":["edit"],"uncertainties":[]}' }
		} as unknown as ToolContext, [{ title: "patch", prompt: "patch", success: "tests pass", readOnly: false }]);
		while ((await import("./runtime.ts")).swarmStatus(dir, "verify-fail", id).status === "running") await Bun.sleep(5);
		expect((await import("./runtime.ts")).swarmStatus(dir, "verify-fail", id).status).toBe("failed");
	} finally {
		await cancelSessionSwarms(dir, "verify-fail");
		rmSync(dir, { recursive: true, force: true });
	}
});


test("downstream DAG work waits for the writer's independent verifier barrier", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-verifier-barrier-"));
	const order: string[] = [];
	try {
		const id = startSwarm({
			cwd: dir,
			swarmSessionId: "barrier",
			spawnAgent: async (args: SpawnAgentArgs) => {
				const label = args.description ?? "";
				order.push(label);
				if (label.startsWith("Verify:")) {
					expect(args.allowedTools).toContain("Bash");
					expect(args.allowedTools).not.toContain("Edit");
					return observedFixtureEvidence(args.verificationScope, dir);
				}
				return { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["src/x.ts:1"]}],"verification":["work"],"uncertainties":[]}' };
			},
		} as unknown as ToolContext, [
			{ title: "writer", prompt: "write", success: "tests pass", readOnly: false },
			{ title: "downstream", prompt: "consume verified result", success: "report", readOnly: true, dependsOn: [0] },
		]);
		while ((await import("./runtime.ts")).swarmStatus(dir, "barrier", id).status === "running") await Bun.sleep(5);
		expect((await import("./runtime.ts")).swarmStatus(dir, "barrier", id).status).toBe("completed");
		expect(order).toEqual(["writer", "Verify: writer", "downstream"]);
	} finally {
		await cancelSessionSwarms(dir, "barrier");
		rmSync(dir, { recursive: true, force: true });
	}
});


function interruptedStore(dir: string, sessionId: string, task: { title: string; prompt: string; success: string; readOnly: boolean; role?: "worker" | "verifier" }) {
	const runId = randomUUID();
	const owner = createHash("sha256").update(sessionId).digest("hex");
	const path = join(dir, ".svelka", "swarm", owner, `${runId}.db`);
	const queue = new SwarmQueue(path);
	queue.setMeta("verifier-execution-contract", "receipts-v1");
	const taskId = queue.add(task.title, JSON.stringify(task), 0, 1);
	expect(queue.claim("dead-worker")?.id).toBe(taskId);
	queue.close();
	return runId;
}

test("explicit resume safely recovers interrupted read-only work", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-resume-read-"));
	const sessionId = "resume-read";
	const runId = interruptedStore(dir, sessionId, {
		title: "inspect",
		prompt: "inspect",
		success: "evidence",
		readOnly: true,
	});
	let calls = 0;
	try {
		expect(swarmStatus(dir, sessionId, runId).status).toBe("interrupted");
		resumeSwarm({
			cwd: dir,
			swarmSessionId: sessionId,
			spawnAgent: async (args: SpawnAgentArgs) => {
				calls++;
				expect(args.readOnly).toBe(true);
				return { content: 'done\\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"checked","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}' };
			},
		} as unknown as ToolContext, runId);
		while (swarmStatus(dir, sessionId, runId).status === "running") await Bun.sleep(5);
		expect(swarmStatus(dir, sessionId, runId).status).toBe("completed");
		expect(calls).toBe(1);
	} finally {
		await cancelSessionSwarms(dir, sessionId);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("explicit resume refuses an ambiguously interrupted writer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-resume-write-"));
	const sessionId = "resume-write";
	const runId = interruptedStore(dir, sessionId, {
		title: "write",
		prompt: "write",
		success: "verified",
		readOnly: false,
		role: "worker",
	});
	try {
		expect(() => resumeSwarm({
			cwd: dir,
			swarmSessionId: sessionId,
			spawnAgent: async () => ({ content: "should not run" }),
		} as unknown as ToolContext, runId)).toThrow("Cannot safely resume");
		expect(swarmStatus(dir, sessionId, runId).status).toBe("interrupted");
	} finally {
		await cancelSessionSwarms(dir, sessionId);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("explicit resume may rerun an interrupted exclusive verifier", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-resume-verifier-"));
	const sessionId = "resume-verifier";
	const runId = interruptedStore(dir, sessionId, {
		title: "Verify: write",
		prompt: "verify",
		success: "tests pass",
		readOnly: false,
		role: "verifier",
	});
	try {
		resumeSwarm({
			cwd: dir,
			swarmSessionId: sessionId,
			spawnAgent: async (args: SpawnAgentArgs) => {
				expect(args.allowedTools).toContain("Bash");
				expect(args.allowedTools).not.toContain("Edit");
				return observedFixtureEvidence(args.verificationScope, dir);
			},
		} as unknown as ToolContext, runId);
		while (swarmStatus(dir, sessionId, runId).status === "running") await Bun.sleep(5);
		expect(swarmStatus(dir, sessionId, runId).status).toBe("completed");
	} finally {
		await cancelSessionSwarms(dir, sessionId);
		rmSync(dir, { recursive: true, force: true });
	}
});


test("structured swarm shares provenance-bounded discoveries in later waves", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-communicating-wave-"));
	const prompts: string[] = [];
	const sessionId = "communicating-wave";
	// The wave shape is chosen from the process-global concurrency budget: with a
	// budget of four every task fits in the first wave and nothing is ever shared.
	// Pin it so the assertion measures sharing, not the ambient environment.
	const previous = process.env.NAKATA_SWARM_CONCURRENCY;
	process.env.NAKATA_SWARM_CONCURRENCY = "3";
	try {
		const tasks = Array.from({ length: 4 }, (_, index) => ({
			title: `inspect-${index}`,
			prompt: `inspect distinct area ${index}`,
			success: `report evidence for area ${index}`,
			readOnly: true,
		}));
		const id = startSwarm({
			cwd: dir,
			swarmSessionId: sessionId,
			spawnAgent: async (args: SpawnAgentArgs) => {
				prompts.push(args.prompt);
				const claim = `finding from ${args.description}`;
				await Bun.sleep(5);
				return {
					content: `done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"${claim}","evidence":["src/${args.description}.ts:1"]}],"verification":["read"],"uncertainties":[]}`,
				};
			},
		} as unknown as ToolContext, tasks);
		while (swarmStatus(dir, sessionId, id).status === "running") await Bun.sleep(5);
		expect(swarmStatus(dir, sessionId, id).status).toBe("completed");
		expect(prompts.some((prompt) => prompt.includes("Shared discoveries from other workers"))).toBe(true);
		const { readOrganizationHistory } = await import("./organization-history.ts");
		const history = readOrganizationHistory(dir);
		expect(history.at(-1)?.communicationMode).toBe("structured");
		expect(history.at(-1)?.discoveries).toBeGreaterThan(0);
	} finally {
		await cancelSessionSwarms(dir, sessionId);
		rmSync(dir, { recursive: true, force: true });
		if (previous === undefined) delete process.env.NAKATA_SWARM_CONCURRENCY;
		else process.env.NAKATA_SWARM_CONCURRENCY = previous;
	}
});

test("dependency-free read tasks use the planned parallel fan-out", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-independent-fanout-"));
	const previous = process.env.NAKATA_SWARM_CONCURRENCY;
	process.env.NAKATA_SWARM_CONCURRENCY = "6";
	let live = 0;
	let peak = 0;
	let started = 0;
	let releaseGate!: () => void;
	const gate = new Promise<void>(resolve => { releaseGate = resolve; });
	const safety = setTimeout(releaseGate, 1_000);
	try {
		const id = startSwarm({ cwd: dir, swarmSessionId: "independent-fanout", spawnAgent: async () => {
			started++;
			peak = Math.max(peak, ++live);
			if (started === 6) releaseGate();
			await gate;
			live--;
			return { content: 'done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["read"]}],"verification":["read"],"uncertainties":[]}' };
		} } as unknown as ToolContext, Array.from({ length: 6 }, (_, i) => ({ title: `read-${i}`, prompt: "read", success: "evidence", readOnly: true })));
		while (swarmStatus(dir, "independent-fanout", id).status === "running") await Bun.sleep(5);
		const status = swarmStatus(dir, "independent-fanout", id);
		expect(status.intelligence?.workerCount).toBe(6);
		expect(peak).toBe(6);
	} finally {
		clearTimeout(safety);
		await cancelSessionSwarms(dir, "independent-fanout");
		if (previous === undefined) delete process.env.NAKATA_SWARM_CONCURRENCY;
		else process.env.NAKATA_SWARM_CONCURRENCY = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fully sequential read DAG uses one runtime worker", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-sequential-fanout-"));
	const previous = process.env.NAKATA_SWARM_CONCURRENCY;
	process.env.NAKATA_SWARM_CONCURRENCY = "6";
	let live = 0;
	let peak = 0;
	try {
		const tasks = Array.from({ length: 4 }, (_, i) => ({
			title: `step-${i}`,
			prompt: "read",
			success: "evidence",
			readOnly: true,
			...(i > 0 ? { dependsOn: [i - 1] } : {}),
		}));
		const id = startSwarm({ cwd: dir, swarmSessionId: "sequential-fanout", spawnAgent: async () => {
			peak = Math.max(peak, ++live);
			await Bun.sleep(20);
			live--;
			return { content: 'done\nSVELKA_EVIDENCE: {"summary":"done","claims":[{"claim":"done","evidence":["read"]}],"verification":["read"],"uncertainties":[]}' };
		} } as unknown as ToolContext, tasks);
		while (swarmStatus(dir, "sequential-fanout", id).status === "running") await Bun.sleep(5);
		const status = swarmStatus(dir, "sequential-fanout", id);
		expect(status.intelligence?.workerCount).toBe(1);
		expect(peak).toBe(1);
	} finally {
		await cancelSessionSwarms(dir, "sequential-fanout");
		if (previous === undefined) delete process.env.NAKATA_SWARM_CONCURRENCY;
		else process.env.NAKATA_SWARM_CONCURRENCY = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
