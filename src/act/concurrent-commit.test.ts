// Regression: ActStore.commit() (the shared path behind record/suspend/resume/
// cancel/close) must serialize its read-check-append across PROCESSES, not just
// within one. Two workers committing to the SAME actId at nearly the same
// instant — even both correctly holding the matching expectedCursor, because
// both read the log before either appended — could both pass the optimistic-
// concurrency (CAS) check and both append an event claiming the same `seq`.
// That corrupts the log: reopen()'s seq-chain validation then throws "seq gap"
// forever after, PERMANENTLY BRICKING the Act (no record/suspend/resume/cancel/
// close ever succeeds on it again).
//
// A same-process Promise.all of store.record() calls would NOT reproduce this:
// Bun/Node's synchronous fs calls never interleave within one process. This
// test spawns real, separate OS processes (mirroring two workers/two terminal
// tabs racing to advance the same Execution) via a tiny helper script, the only
// way to exercise the actual race window.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActStore } from "./store.ts";

const SETUP_HELPER = `
import { ActStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).pathname)};
const [cwd, home] = process.argv.slice(2);
const store = new ActStore(cwd, home);
const act = store.open({ sessionId: "s1", goal: "race test" });
console.log(act.id);
`;

const COMMIT_HELPER = `
import { ActStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).pathname)};
const [cwd, home, actId, label] = process.argv.slice(2);
const store = new ActStore(cwd, home);
try {
	const result = store.record(actId, { from: label });
	console.log("ok", result.cursor);
} catch (e) {
	console.log("error", e instanceof Error ? e.message : String(e));
}
`;

async function spawnAndCapture(
	helperPath: string,
	args: string[],
): Promise<{ stdout: string; exitCode: number }> {
	const proc = Bun.spawn({ cmd: ["bun", helperPath, ...args], stdout: "pipe", stderr: "pipe" });
	const [stdout, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		proc.exited,
	]);
	return { stdout: stdout.trim(), exitCode };
}

describe("ActStore.commit — cross-process race", () => {
	test("N concurrent processes committing to the SAME actId never corrupt the seq chain", async () => {
		const home = mkdtempSync(join(tmpdir(), "svelka-act-race-"));
		const helperDir = mkdtempSync(join(tmpdir(), "svelka-act-race-helper-"));
		const setupPath = join(helperDir, "setup.ts");
		const commitPath = join(helperDir, "commit-one.ts");
		writeFileSync(setupPath, SETUP_HELPER, "utf8");
		writeFileSync(commitPath, COMMIT_HELPER, "utf8");
		const cwd = "/workspace/act-race-project";
		try {
			const setup = await spawnAndCapture(setupPath, [cwd, home]);
			expect(setup.exitCode).toBe(0);
			const actId = setup.stdout;
			expect(actId.length).toBeGreaterThan(0);

			const CONCURRENCY = 8;
			const results = await Promise.all(
				Array.from({ length: CONCURRENCY }, (_, i) =>
					spawnAndCapture(commitPath, [cwd, home, actId, `worker${i}`]),
				),
			);
			for (const r of results) expect(r.exitCode).toBe(0);

			// Every commit must have either succeeded with a DISTINCT cursor, or been
			// cleanly rejected (this store call passes no expectedCursor, so every
			// commit should succeed — none should error). The real regression is a
			// corrupted log: if two commits both computed the same next seq, either
			// this loop would see a duplicate cursor, or reopen() below would throw.
			const cursors = results
				.map((r) => r.stdout.split(" "))
				.filter(([status]) => status === "ok")
				.map(([, cursor]) => Number(cursor));
			expect(cursors.length).toBe(CONCURRENCY); // none should have errored
			expect(new Set(cursors).size).toBe(CONCURRENCY); // every cursor distinct

			// The store must still be able to read the Act back: a corrupted
			// (duplicate-seq) log makes reopen() throw "seq gap" and permanently
			// bricks the Act (no further record/suspend/resume/cancel/close can ever
			// succeed on it again).
			const store = new ActStore(cwd, home);
			const reopened = store.reopen(actId);
			expect(reopened.cursor).toBe(1 + CONCURRENCY); // open + N records, dense
			// And the Act must still be writable going forward (not bricked).
			const followUp = store.record(actId, { from: "sanity-followup" });
			expect(followUp.cursor).toBe(2 + CONCURRENCY);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(helperDir, { recursive: true, force: true });
		}
	}, 30_000);
});
