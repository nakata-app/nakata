// Opt-in native HTTP integration against the installed local Mnemonics runtime.
// Uses an owned disposable database and ephemeral port, never the shared 7810.

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordMemoryFeedback } from "../src/memory/mnemonics-feedback.ts";
import { retrieveTurnMemory } from "../src/memory/mnemonics-turn.ts";
import { writeTurnMemory } from "../src/memory/mnemonics-writeback.ts";
import { flushPendingMemory } from "../src/memory/pending.ts";
import { findExecutable } from "../src/utils/executable.ts";

if (!process.argv.includes("--run")) throw new Error("Explicit --run is required; this starts an isolated local fixture daemon.");
const executable = findExecutable("mnemonics");
if (!executable) throw new Error("Installed mnemonics executable is required");
const reservation = createServer();
await new Promise<void>((resolve, reject) => {
	reservation.once("error", reject);
	reservation.listen(0, "127.0.0.1", resolve);
});
const address = reservation.address();
assert(address && typeof address === "object");
const port = address.port;
await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
const root = mkdtempSync(join(tmpdir(), "svelka-native-memory-live-"));
const url = `http://127.0.0.1:${port}`;
const profile = `native-fixture-${randomUUID()}`;
const ns = `sessions:${profile}`;
process.env.SVELKA_PROFILE = profile;
process.env.SVELKA_MNEMONICS_URL = url;
process.env.SVELKA_MEMORY_PER_TURN = "1";
process.env.SVELKA_MEMORY_WRITEBACK = "1";
process.env.SVELKA_MEMORY_FEEDBACK = "1";
try {
const child = spawn(executable, ["serve", "--port", String(port), "--path", join(root, "store")], {
	stdio: ["ignore", "pipe", "pipe"],
	env: { PATH: process.env.PATH, HOME: process.env.HOME,
		HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", MNEMONICS_FASTEMBED_REPAIR: "0",
		OMP_NUM_THREADS: "1", TOKENIZERS_PARALLELISM: "false" },
});
let output = "";
child.stdout.on("data", data => { output = (output + String(data)).slice(-2_000); });
child.stderr.on("data", data => { output = (output + String(data)).slice(-2_000); });
let spawnError: Error | undefined;
child.once("error", error => { spawnError = error; });
// events.once(child, "close") rejects on spawn error before the health loop
// awaits it. Cleanup must always have a nonrejecting completion to await.
const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
const deadline = setTimeout(() => child.kill("SIGKILL"), 90_000);
async function json(path: string, body?: unknown, timeoutMs = 5_000): Promise<Record<string, any>> {
	const response = await fetch(`${url}${path}`, { method: body === undefined ? "GET" : "POST",
		headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs) });
	assert(response.ok, `${path}: HTTP ${response.status}`);
	return await response.json() as Record<string, any>;
}
function fixtureMetadata(id: number): Record<string, unknown> {
	const db = new Database(join(root, "store", "memories.db"), { readonly: true });
	try {
		const row = db.query("SELECT meta FROM memories WHERE id = ? AND ns = ?").get(id, ns) as { meta: string } | null;
		assert(row, "fixture row exists in its own namespace");
		return JSON.parse(row.meta) as Record<string, unknown>;
	} finally { db.close(); }
}
try {
	const readyBy = Date.now() + 10_000;
	while (true) {
		if (spawnError) throw spawnError;
		try { await json("/health", undefined, 500); break; }
		catch { if (spawnError) throw spawnError; if (Date.now() >= readyBy || child.exitCode !== null || child.signalCode !== null) throw new Error("fixture daemon did not become healthy"); await Bun.sleep(50); }
	}
	await json("/warmup", { ns }, 45_000);
	const request = "Explain the native memory timeout cleanup fixture";
	const learned = "Native fixture: timeout cleanup belongs in finally, with bounded shutdown draining.";
	const ambient = await writeTurnMemory({ userText: request, assistantText: "investigation in progress", cwd: root,
		sessionId: "native-fixture", outcome: "INCONCLUSIVE" });
	assert(ambient?.stored && ambient.id, "ambient native ingest must persist");
	const verified = await writeTurnMemory({ userText: request, assistantText: learned, cwd: root,
		sessionId: "native-fixture", outcome: "VERIFIED" });
	assert(verified?.stored && verified.id, "verified native ingest must persist");
	const stored = await json(`/memory/${verified.id}`);
	assert.equal(stored.ns, ns);
	assert.equal(stored.tier, 1);
	assert.equal(fixtureMetadata(verified.id).verified, true);
	assert.equal(stored.summary, learned);
	const retrieved = await retrieveTurnMemory({ query: "native memory timeout cleanup finally", cwd: root });
	assert(retrieved, "native retrieval must return an episode");
	assert(retrieved.entries.some(entry => entry.id === verified.id), "native retrieval must find verified episode");
	assert(!retrieved.entries.some(entry => entry.id === ambient.id), "verified episode must retire the ambient slot");
	assert(retrieved.promptSection.includes("bounded shutdown draining"), "retrieved prompt must preserve outcome");
	assert.deepEqual(await recordMemoryFeedback({ ids: [verified.id], success: true }), { updated: 1, missing: 0 });
	assert.deepEqual(await recordMemoryFeedback({ ids: [verified.id], success: false }), { updated: 1, missing: 0 });
	const feedback = fixtureMetadata(verified.id);
	assert.equal(feedback.retrieval_success_count, 1);
	assert.equal(feedback.retrieval_failure_count, 1);
	assert.equal(await flushPendingMemory(), true);
	console.log(JSON.stringify({ result: "PASS", namespace: ns, checks: ["native ingest", "verified tier", "ambient retirement", "native retrieval", "outcome roundtrip", "positive and negative feedback", "bounded flush"], sharedPortTouched: false, providerCalls: 0 }));
} catch (error) {
	console.error(output);
	throw error;
} finally {
	clearTimeout(deadline);
	child.kill("SIGTERM");
	const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
	try { await closed; }
	finally { clearTimeout(force); }
}
} finally {
	rmSync(root, { recursive: true, force: true });
}
