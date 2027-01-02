import { describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendEpisodeOutcome,
	evolutionStorePaths,
	readEpisodeOutcomes,
} from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

const STORE_MODULE = JSON.stringify(new URL("./store.ts", import.meta.url).pathname);
const READER_HELPER = `
import { readEpisodeOutcomes } from ${STORE_MODULE};
const home = process.argv[2];
try {
  const ids = readEpisodeOutcomes({ home }).map((e) => e.episodeId);
  console.log(JSON.stringify({ ok: true, ids }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
}
`;

async function readInFreshProcess(home: string): Promise<{ ok: boolean; ids?: string[]; error?: string }> {
	return runInFreshProcess(home, "read");
}

async function runInFreshProcess(
	home: string,
	mode: "read" | "prime-append",
): Promise<{ ok: boolean; ids?: string[]; error?: string }> {
	const dir = mkdtempSync(join(tmpdir(), "evolution-snapshot-helper-"));
	const helperPath = join(dir, "read.ts");
	const helperSource =
		mode === "read"
			? READER_HELPER
			: `
import { appendEpisodeOutcome, primeEpisodeStore, readEpisodeOutcomes } from ${STORE_MODULE};
const home = process.argv[2];
const episode = (episodeId: string) => ({
  version: 1,
  episodeId,
  sessionId: "snapshot-helper-session",
  repository: { cwdDigest: "cwd", initialHead: null, attestation: "attestation" },
  hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
  toolTrace: [],
  workspace: { beforeHash: "before", afterHash: "after" },
  mutations: [],
  checks: [],
  stopReason: "completed",
  durationMs: 1,
  tokens: { input: 1, output: 1 },
  costUsd: 0,
  outcome: "VERIFIED",
  startedAt: "2026-09-16T00:00:00.000Z",
  finishedAt: "2026-09-16T00:00:01.000Z",
});
try {
  await primeEpisodeStore(home);
  appendEpisodeOutcome({ home, episode: episode("one") });
  appendEpisodeOutcome({ home, episode: episode("three") });
  const ids = readEpisodeOutcomes({ home }).map((e) => e.episodeId);
  console.log(JSON.stringify({ ok: true, ids }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
}
`;
	writeFileSync(helperPath, helperSource, "utf8");
	const proc = Bun.spawn({
		cmd: [process.execPath, helperPath, home],
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (exitCode !== 0) throw new Error(`reader helper failed (${exitCode}): ${stderr}`);
		const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}";
		return JSON.parse(line) as { ok: boolean; ids?: string[]; error?: string };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function episode(episodeId: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId,
		sessionId: "snapshot-session",
		repository: { cwdDigest: "cwd", initialHead: null, attestation: "attestation" },
		hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
		toolTrace: [],
		workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [],
		checks: [],
		stopReason: "completed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "VERIFIED",
		startedAt: "2026-09-16T00:00:00.000Z",
		finishedAt: "2026-09-16T00:00:01.000Z",
	};
}

function withHome(run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-"));
	try {
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

describe("evolution outcome snapshot", () => {
	test("a full verification writes a snapshot that serves the next process's first read", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			appendEpisodeOutcome({ home, episode: episode("two") });
			const paths = evolutionStorePaths(home);
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["one", "two"]);
			const snap = JSON.parse(readFileSync(paths.snapshot, "utf8")) as {
				version: number;
				sequence: number;
				offset: number;
				episodes: Array<{ episodeId: string }>;
			};
			expect(snap.version).toBe(1);
			expect(snap.sequence).toBe(2);
			expect(snap.offset).toBe(readFileSync(paths.events).length);
			expect(snap.episodes.map((e) => e.episodeId)).toEqual(["one", "two"]);

			const fresh = await readInFreshProcess(home);
			expect(fresh).toEqual({ ok: true, ids: ["one", "two"] });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a fresh process verifies only the frames appended after the snapshot", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-tail-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			appendEpisodeOutcome({ home, episode: episode("two") });
			readEpisodeOutcomes({ home });
			const paths = evolutionStorePaths(home);
			const snapBefore = JSON.parse(readFileSync(paths.snapshot, "utf8")) as { sequence: number };
			appendEpisodeOutcome({ home, episode: episode("three") });
			const snapAfter = JSON.parse(readFileSync(paths.snapshot, "utf8")) as { sequence: number };
			// appendEpisodeOutcome does not rewrite the snapshot; the next process
			// validates the appended tail from the snapshot's chain tip.
			expect(snapBefore.sequence).toBe(2);
			expect(snapAfter.sequence).toBe(2);

			const fresh = await readInFreshProcess(home);
			expect(fresh).toEqual({ ok: true, ids: ["one", "two", "three"] });
			// Below the refresh threshold the snapshot stays at its verified base;
			// the next process re-verifies only the same small tail.
			const after = JSON.parse(readFileSync(paths.snapshot, "utf8")) as { sequence: number };
			expect(after.sequence).toBe(2);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a tampered log is re-verified in a fresh process instead of trusting the snapshot", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-tamper-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			appendEpisodeOutcome({ home, episode: episode("two") });
			readEpisodeOutcomes({ home });
			const paths = evolutionStorePaths(home);
			const raw = readFileSync(paths.events, "utf8");
			const tampered = raw.replace('"episodeId":"one"', '"episodeId":"onf"');
			expect(tampered).not.toBe(raw);
			expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(raw));
			writeFileSync(paths.events, tampered, "utf8");

			const fresh = await readInFreshProcess(home);
			expect(fresh.ok).toBe(false);
			expect(fresh.error).toMatch(/event hash chain is broken/);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a corrupt snapshot is ignored and the log is fully verified", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-corrupt-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			readEpisodeOutcomes({ home });
			const paths = evolutionStorePaths(home);
			writeFileSync(paths.snapshot, "{not json", "utf8");
			const fresh = await readInFreshProcess(home);
			expect(fresh).toEqual({ ok: true, ids: ["one"] });
			// The fallback verification rewrote a valid snapshot.
			const repaired = JSON.parse(readFileSync(paths.snapshot, "utf8")) as { sequence: number };
			expect(repaired.sequence).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("the fresh process serves the snapshot without re-parsing the log", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-fastpath-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			appendEpisodeOutcome({ home, episode: episode("two") });
			readEpisodeOutcomes({ home });
			const paths = evolutionStorePaths(home);
			// Same-length edit inside the snapshot: if the fast path is taken the
			// fresh process returns the snapshot's value; a full re-parse of the
			// log would return the log's original ids instead. This is the same
			// trust boundary as the writer-owned checkpoint (a local process that
			// can rewrite the store can rewrite both), and it proves the fast path.
			const raw = readFileSync(paths.snapshot, "utf8");
			expect(raw).toContain('"episodeId":"one"');
			// Rewrite the episode id in both the episode and the location index so
			// the edited snapshot remains internally consistent (validation runs
			// before trust; a mismatch falls back to the log).
			writeFileSync(
				paths.snapshot,
				raw.replaceAll('"episodeId":"one"', '"episodeId":"ONE"').replace('["one",', '["ONE",'),
				"utf8",
			);
			const fresh = await readInFreshProcess(home);
			expect(fresh).toEqual({ ok: true, ids: ["ONE", "two"] });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a symlink at the snapshot path is never written through", () => {
		withHome((home) => {
			appendEpisodeOutcome({ home, episode: episode("one") });
			const paths = evolutionStorePaths(home);
			const target = join(home, "outside-snapshot-target");
			writeFileSync(target, "untouched", "utf8");
			symlinkSync(target, paths.snapshot, "file");
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["one"]);
			expect(readFileSync(target, "utf8")).toBe("untouched");
		});
	});

	test("a torn trailing frame is never served from the snapshot", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-torn-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			readEpisodeOutcomes({ home });
			appendFileSync(evolutionStorePaths(home).events, '{"version":1');
			const fresh = await readInFreshProcess(home);
			expect(fresh).toEqual({ ok: true, ids: ["one"] });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("priming from the snapshot restores the episode index for dedup and warm appends", async () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-snapshot-prime-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("one") });
			appendEpisodeOutcome({ home, episode: episode("two") });
			readEpisodeOutcomes({ home });
			// New process: prime from the snapshot, then append a duplicate of an
			// episode that only exists before the snapshot's offset and a new id.
			const fresh = await runInFreshProcess(home, "prime-append");
			expect(fresh).toEqual({ ok: true, ids: ["one", "two", "three"] });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a snapshot whose location index disagrees with its episodes is rejected", () => {
		withHome((home) => {
			appendEpisodeOutcome({ home, episode: episode("one") });
			readEpisodeOutcomes({ home });
			const paths = evolutionStorePaths(home);
			const snap = JSON.parse(readFileSync(paths.snapshot, "utf8")) as {
				episodeLocations: Array<[string, number, number]>;
			};
			snap.episodeLocations = [["missing", 0, 1]];
			writeFileSync(paths.snapshot, JSON.stringify(snap), "utf8");
			// Invalid snapshot falls back to the verified log and repairs it.
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["one"]);
		});
	});
});