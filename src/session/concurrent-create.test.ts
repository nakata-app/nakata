// Regression: createSession's seq assignment (getNextSeq scan + saveSessionMeta
// write) must be atomic across PROCESSES, not just within one. Two svelka tabs
// opened in the same project can both start a fresh session at nearly the same
// instant; without a lock, both read the same "max seq so far" and both persist
// seq+1, producing two sessions that collide on the SAME displayed "#N" — and
// /resume N (entry.ts matches by session.seq === N) then silently resolves to
// whichever collides first, discarding the other with no error.
//
// A same-process Promise.all of createSession calls would NOT reproduce this:
// Bun/Node's synchronous fs calls never interleave within one process. This
// test spawns real, separate OS processes (mirroring two terminal tabs) via a
// tiny helper script, the only way to exercise the actual race window.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = `
import { createSession, appendMessage } from ${JSON.stringify(new URL("./jsonl-store.ts", import.meta.url).pathname)};
const [cwd, home] = process.argv.slice(2);
const session = createSession(cwd, home);
// listSessions only sees sessions with an existing .jsonl file (created on
// first appendMessage), matching how a real turn always writes the user
// message immediately after createSession.
appendMessage(session, { type: "user", content: "race", timestamp: new Date().toISOString() });
console.log(session.id);
`;

describe("createSession seq assignment — cross-process race", () => {
	test("N concurrent processes creating sessions in the same project never collide on seq", async () => {
		const home = mkdtempSync(join(tmpdir(), "svelka-seqrace-"));
		const helperDir = mkdtempSync(join(tmpdir(), "svelka-seqrace-helper-"));
		const helperPath = join(helperDir, "create-one.ts");
		writeFileSync(helperPath, HELPER, "utf8");
		const cwd = "/workspace/seq-race-project";
		try {
			const CONCURRENCY = 8;
			const procs = Array.from({ length: CONCURRENCY }, () =>
				Bun.spawn({
					cmd: ["bun", helperPath, cwd, home],
					stdout: "pipe",
					stderr: "pipe",
				}),
			);
			const results = await Promise.all(
				procs.map(async (proc) => {
					const [stdout, stderr, exitCode] = await Promise.all([
						new Response(proc.stdout).text(),
						new Response(proc.stderr).text(),
						proc.exited,
					]);
					return { stdout: stdout.trim(), stderr, exitCode };
				}),
			);
			for (const r of results) {
				expect(r.exitCode).toBe(0);
			}
			const ids = results.map((r) => r.stdout);
			expect(new Set(ids).size).toBe(CONCURRENCY); // every process got a distinct session id

			const { listSessions } = await import("./jsonl-store.ts");
			const sessions = listSessions(cwd, home, { includeFirstUserLine: false });
			expect(sessions.length).toBe(CONCURRENCY);
			const seqs = sessions.map((s) => s.seq);
			// The actual regression: every seq must be defined and unique. Before
			// the fix, two (or more) processes computed the identical "next seq"
			// because getNextSeq's scan and saveSessionMeta's write were not
			// atomic across processes, so duplicates showed up here.
			expect(seqs.every((s) => typeof s === "number")).toBe(true);
			expect(new Set(seqs).size).toBe(CONCURRENCY);
			// And they must form a dense 1..N run — every slot filled exactly once.
			expect([...seqs].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
				Array.from({ length: CONCURRENCY }, (_, i) => i + 1),
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(helperDir, { recursive: true, force: true });
		}
	}, 30_000);
});
