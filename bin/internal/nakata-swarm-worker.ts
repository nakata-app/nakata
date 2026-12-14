#!/usr/bin/env bun

// svelka-swarm worker — tek süreçlik task çalıştırıcı.
// Döngü: claim → heartbeat → simülasyon veya gerçek prompt → complete/fail.
// Süreç sinyal/kill -9'a karşı lease ile korunur: scheduler sweep geri alır.

import { nakataEnv } from "../../src/compat/nakata-env.ts";
import { MAX_SWARM_CONCURRENCY } from "../../src/swarm/concurrency.ts";
import { SwarmQueue } from "../../src/swarm/queue.ts";

const [dbPath, workerId, flag] = process.argv.slice(2);
if (!dbPath || !workerId) {
	console.error("usage: nakata-swarm-worker <dbPath> <workerId> [--sim|--live] [--quiet]");
	process.exit(2);
}
const live = flag === "--live";
const quiet = process.argv.includes("--quiet");

// Global eşzamanlılık cap'i: supervisor SWARM_MAX_ACTIVE_TURNS env'iyle verir.
const maxActive = Number(process.env.SWARM_MAX_ACTIVE_TURNS ?? 4);
if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > MAX_SWARM_CONCURRENCY) throw new Error(`Invalid active task limit; expected 1-${MAX_SWARM_CONCURRENCY}`);

const q = new SwarmQueue(dbPath);
let alive = true;
let activeChild: ReturnType<typeof Bun.spawn> | undefined;
let stopTimer: ReturnType<typeof setTimeout> | undefined;

function stop(): void {
	alive = false;
	activeChild?.kill();
	if (activeChild && !stopTimer) {
		const child = activeChild;
		stopTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
		stopTimer.unref();
	}
}

process.on("SIGTERM", () => {
	stop();
});
process.on("SIGINT", () => {
	stop();
});

// Heartbeat: 30 sn'de bir tüm aktif claim'leri tazele
const hbTimer = setInterval(() => {
	try {
		q.heartbeat(workerId);
	} catch {
		/* busy — sonraki tik düzeltir */
	}
}, 30_000);

// Gerçek model çağrısı (--live): nakata -p <description>, tek turn cap'li.
// --sim (default): 100-400ms sahte execution, pilot/ölçüm için.
async function execute(taskId: number, title: string, description: string): Promise<string> {
	if (!live) {
		const ms = 100 + Math.floor(Math.random() * 300);
		await Bun.sleep(ms);
		return `sim-result(${title}, ${ms}ms)`;
	}
	const prompt = description.trim() || title;
	const args = [nakataEnv("BIN") ?? "nakata", "-p", prompt, "--lean", "--output-format", "text", "--max-time", "300"];
	const proc = Bun.spawn(args, {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, NAKATA_LEAN: "1" },
	});
	activeChild = proc;
	const [out, err] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	const code = await proc.exited;
	if (stopTimer) clearTimeout(stopTimer);
	stopTimer = undefined;
	activeChild = undefined;
	if (code !== 0) throw new Error(`nakata exit ${code}: ${err.slice(0, 500)}`);
	if (!out.trim()) throw new Error("Nakata returned an empty result");
	return out.trim();
}

let claimed = 0;
let idleSince = Date.now();
while (alive) {
	const task = q.claim(workerId, maxActive);
	if (!task) {
		// kuyruk boş — kısa bekle, yeni task gelebilir
		await Bun.sleep(500);
		const stats = q.stats();
		if (stats.pending || stats.running) idleSince = Date.now();
		if (Date.now() - idleSince > 120_000) break;
		continue;
	}
	claimed++;
	idleSince = Date.now();
	try {
		const result = await execute(task.id, task.title, task.description);
		if (!q.complete(workerId, task.id, result)) throw new Error("Task ownership was lost; result was not accepted");
		if (!quiet) console.log(JSON.stringify({ w: workerId, done: task.id }));
	} catch (err) {
		q.fail(workerId, task.id, String(err));
		if (!quiet) console.log(JSON.stringify({ w: workerId, fail: task.id }));
	}
}
clearInterval(hbTimer);
q.close();
if (!quiet) console.log(JSON.stringify({ w: workerId, exit: "done", claimed }));
