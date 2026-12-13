// SwarmQueue testleri: claim sırası, lease sweep, retry backoff, complete guard.
import { describe, test, expect, afterAll } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { SwarmQueue } from "./queue.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Süreç başına benzersiz tmp dizini: sabit /tmp yolu, paralel koşan ikinci bir
// test süreciyle (başka nakata oturumu, CI) çakışıp DB'yi alttan siliyordu —
// 2026-10-14 verify'da 0.3ms'lik anında fail'lerin kök nedeni.
const ROOT = mkdtempSync(join(tmpdir(), "svelka-swarm-test-"));
const DB = join(ROOT, "test-queue.db");

function freshQueue(taskCount: number): SwarmQueue {
	rmSync(ROOT, { recursive: true, force: true });
	mkdirSync(ROOT, { recursive: true });
	const q = new SwarmQueue(DB);
	for (let i = 0; i < taskCount; i++) q.add(`t-${i}`, `d-${i}`);
	return q;
}

const open: SwarmQueue[] = [];
afterAll(() => {
	for (const q of open) {
		try {
			q.close();
		} catch {
			/* zaten kapalı */
		}
	}
	rmSync(ROOT, { recursive: true, force: true });
});

describe("SwarmQueue", () => {
	test("claim FIFO sırayla verir, boşta null döner", () => {
		const q = freshQueue(3);
		expect(q.claim("w1")?.id).toBe(1);
		expect(q.claim("w1")?.id).toBe(2);
		expect(q.claim("w2")?.id).toBe(3);
		expect(q.claim("w3")).toBeNull();
		q.close();
	});

	test("heartbeat claim_ts yeniler, sweep fresh claim'e dokunmaz", () => {
		const q = freshQueue(1);
		const t = q.claim("w1");
		expect(t).not.toBeNull();
		q.heartbeat("w1");
		const s = q.sweep();
		expect(s.reclaimed).toBe(0);
		expect(q.stats().running).toBe(1);
		q.close();
	});

	test("stale lease sweep ile geri alınır ve pending'e döner", () => {
		const q = freshQueue(1);
		const t = q.claim("w1");
		expect(t).not.toBeNull();
		// claim_ts'i 3 dakika eskilt (lease dışı)
		q.backdateClaim(t!.id, Date.now() - 180_000);
		const s = q.sweep();
		expect(s.reclaimed).toBe(1);
		const st = q.stats();
		expect(st.pending).toBe(1);
		expect(st.running).toBe(0);
		q.close();
	});

	test("complete yalnız claim sahibine çalışır", () => {
		const q = freshQueue(1);
		const t = q.claim("w1");
		expect(t).not.toBeNull();
		q.complete("w2", t!.id, "x"); // yabancı: no-op
		expect(q.stats().done).toBe(0);
		q.complete("w1", t!.id, "ok");
		expect(q.stats().done).toBe(1);
		q.close();
	});

	test("fail retry pending'e döner, max_retries sonrası failed", () => {
		const q = freshQueue(1);
		const t = q.claim("w1");
		expect(t).not.toBeNull();
		q.fail("w1", t!.id, "boom");
		expect(q.stats().pending).toBe(1); // retry 1
		// backoff'ları atla ki sonraki claim'ler hemen gelsin
		q.backdateBackoff(t!.id, Date.now() - 1);
		const t2 = q.claim("w2");
		expect(t2).not.toBeNull();
		q.fail("w2", t2!.id, "boom2");
		q.backdateBackoff(t2!.id, Date.now() - 1);
		const t3 = q.claim("w2");
		expect(t3).not.toBeNull();
		q.fail("w2", t3!.id, "boom3");
		const st = q.stats();
		expect(st.failed).toBe(1); // retries 3 > max 3
		expect(st.pending).toBe(0);
		q.close();
	});

	test("backoff_until süresi dolmadan pending görünmez", () => {
		const q = freshQueue(1);
		const t = q.claim("w1");
		expect(t).not.toBeNull();
		q.fail("w1", t!.id, "boom");
		expect(q.claim("w2")).toBeNull(); // backoff 30sn
		q.close();
	});
});

test("dependency task is claimable only after all parents complete", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const a = q.add("discover");
		const b = q.add("review");
		const child = q.add("verify", "", 0, 3, [a, b]);
		const first = q.claim("w1")!;
		const second = q.claim("w2")!;
		expect(new Set([first.id, second.id])).toEqual(new Set([a, b]));
		expect(q.claim("w3")).toBeNull();
		q.complete("w1", first.id, "done");
		expect(q.claim("w3")).toBeNull();
		q.complete("w2", second.id, "done");
		expect(q.claim("w3")?.id).toBe(child);
	} finally { q.close(); }
});

test("missing dependency fails closed instead of running child early", () => {
	const q = new SwarmQueue(":memory:");
	try {
		q.add("child", "", 0, 3, [999]);
		expect(q.claim("w")).toBeNull();
	} finally { q.close(); }
});


test("swarm metadata survives queue reopen", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-meta-"));
	const db = join(dir, "queue.db");
	try {
		const q = new SwarmQueue(db);
		q.setMeta("intelligence", JSON.stringify({ complexity: "complex", workerCount: 3 }));
		q.close();
		const reopened = new SwarmQueue(db);
		try {
			expect(JSON.parse(reopened.getMeta("intelligence") ?? "{}")).toMatchObject({ complexity: "complex", workerCount: 3 });
		} finally { reopened.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});


test("failed prerequisite fails dependent chain instead of leaving it interrupted", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const parent = q.add("parent", "", 0, 1);
		const child = q.add("child", "", 0, 1, [parent]);
		const grandchild = q.add("grandchild", "", 0, 1, [child]);
		const claimed = q.claim("w")!;
		expect(claimed.id).toBe(parent);
		q.fail("w", parent, "boom");
		const rows = q.results();
		expect(rows.find(r => r.id === parent)?.status).toBe("failed");
		expect(rows.find(r => r.id === child)?.status).toBe("failed");
		expect(rows.find(r => r.id === grandchild)?.status).toBe("failed");
		expect(q.claim("other")).toBeNull();
	} finally { q.close(); }
});


test("explicit recovery requeues only selected running tasks", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const first = q.add("first");
		const second = q.add("second");
		expect(q.claim("w1")?.id).toBe(first);
		expect(q.claim("w2")?.id).toBe(second);
		expect(q.requeueRunning([first])).toBe(1);
		expect(q.results().find(row => row.id === first)?.status).toBe("pending");
		expect(q.results().find(row => row.id === second)?.status).toBe("running");
	} finally {
		q.close();
	}
});


test("retryable failures preserve dependents; terminal failures propagate exactly once", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const parent = q.add("parent", "", 0, 2);
		const child = q.add("child", "", 0, 2, [parent]);
		const grandchild = q.add("grandchild", "", 0, 2, [child]);
		expect(q.claim("owner")?.id).toBe(parent);
		q.fail("not-the-owner", parent, "stale failure");
		expect(q.stats()).toEqual({ pending: 2, running: 1, done: 0, failed: 0 });
		q.fail("owner", parent, "transient");
		expect(q.stats()).toEqual({ pending: 3, running: 0, done: 0, failed: 0 });
		expect(q.claim("other")).toBeNull();
		q.backdateBackoff(parent, Date.now() - 1);
		expect(q.claim("owner")?.id).toBe(parent);
		q.fail("owner", parent, "terminal");
		expect(q.results().map(row => row.status)).toEqual(["failed", "failed", "failed"]);
		expect(q.stats()).toEqual({ pending: 0, running: 0, done: 0, failed: 3 });
		expect(q.claim("other")).toBeNull();
		expect(grandchild).toBeGreaterThan(child);
	} finally {
		q.close();
	}
});

test("real independent bun processes atomically drain a shared WAL queue without duplicate claims", async () => {
	const sourceUrl = new URL("./queue.ts", import.meta.url).href;
	const childSource = [
		"import { SwarmQueue } from " + JSON.stringify(sourceUrl) + ";",
		"const [dbPath, workerId, rawCap] = process.argv.slice(-3);",
		"const cap = Number(rawCap);",
		"const queue = new SwarmQueue(dbPath);",
		"const ids = [];",
		"let maximum = 0;",
		"try {",
		"  for (;;) {",
		"    const task = queue.claim(workerId, cap);",
		"    if (!task) {",
		"      const snapshot = queue.stats();",
		"      if (snapshot.pending === 0 && snapshot.running === 0) break;",
		"      await Bun.sleep(1);",
		"      continue;",
		"    }",
		"    maximum = Math.max(maximum, queue.stats().running);",
		"    if (cap > 0 && maximum > cap) throw new Error('atomic capacity exceeded');",
		"    await Bun.sleep(1);",
		"    if (!queue.complete(workerId, task.id, 'committed by ' + workerId)) {",
		"      throw new Error('lost ownership of task ' + task.id);",
		"    }",
		"    ids.push(task.id);",
		"  }",
		"  console.log(JSON.stringify({ ids, maximum }));",
		"} finally { queue.close(); }",
	].join("\n");

	for (const maxActive of [0, 4]) {
		const root = mkdtempSync(join(tmpdir(), "nakata-gen002-multiprocess-"));
		const db = join(root, "queue.db");
		const taskCount = 160;
		const processes: ChildProcess[] = [];
		try {
			const seeded = new SwarmQueue(db);
			try {
				for (let i = 0; i < taskCount; i++) seeded.add("work-" + i);
			} finally {
				seeded.close();
			}
			const runWorker = (index: number) => new Promise<{ ids: number[]; maximum: number }>((resolve, reject) => {
				const proc = spawn(process.execPath, ["-e", childSource, db, "process-" + index, String(maxActive)], {
					cwd: process.cwd(),
					stdio: ["ignore", "pipe", "pipe"],
					env: { ...process.env, NODE_ENV: "production" },
				});
				processes.push(proc);
				let output = "";
				let errors = "";
				proc.stdout?.on("data", chunk => { output += String(chunk); });
				proc.stderr?.on("data", chunk => { errors += String(chunk); });
				proc.once("error", reject);
				proc.once("close", code => {
					if (code !== 0) {
						reject(new Error("worker " + index + " exited " + code + ": " + errors));
						return;
					}
					try {
						resolve(JSON.parse(output.trim()) as { ids: number[]; maximum: number });
					} catch {
						reject(new Error("invalid worker output: " + output + " stderr: " + errors));
					}
				});
			});
			const results = await Promise.all(Array.from({ length: 8 }, (_, i) => runWorker(i)));
			const ids = results.flatMap(result => result.ids);
			expect(ids).toHaveLength(taskCount);
			expect(new Set(ids).size).toBe(taskCount);
			if (maxActive !== 0) {
				expect(results.every(result => result.maximum <= maxActive)).toBe(true);
			}
			const reopened = new SwarmQueue(db);
			try {
				expect(reopened.stats()).toEqual({ pending: 0, running: 0, done: taskCount, failed: 0 });
				expect(reopened.results()).toHaveLength(taskCount);
				expect(reopened.results().every(row => row.status === "done" && row.result?.startsWith("committed by "))).toBe(true);
			} finally {
				reopened.close();
			}
		} finally {
			for (const proc of processes) {
				if (proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
			}
			rmSync(root, { recursive: true, force: true });
		}
	}
}, 30_000);


test("a saturated capacity hint never hides a newly freed slot", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const firstId = q.add("first");
		const secondId = q.add("second");
		expect(q.claim("first-worker", 1)?.id).toBe(firstId);
		expect(q.claim("second-worker", 1)).toBeNull();
		expect(q.claim("second-worker", 1)).toBeNull();
		expect(q.complete("first-worker", firstId, "ok")).toBe(true);
		expect(q.claim("second-worker", 1)?.id).toBe(secondId);
		expect(q.complete("second-worker", secondId, "ok")).toBe(true);
		expect(q.stats()).toEqual({ pending: 0, running: 0, done: 2, failed: 0 });
	} finally {
		q.close();
	}
});
