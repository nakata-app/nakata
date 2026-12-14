import { describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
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

function episode(episodeId: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId,
		sessionId: "cache-integrity-session",
		repository: {
			cwdDigest: "cwd",
			initialHead: null,
			attestation: "attestation",
		},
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

describe("evolution verified-tail cache", () => {
	test("invalidates the fast path when the event file changes and re-verifies the full chain", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-cache-tamper-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("episode-1") });
			appendEpisodeOutcome({ home, episode: episode("episode-2") });
			const { events } = evolutionStorePaths(home);
			const raw = readFileSync(events, "utf8");
			const tampered = raw.replace(
				'"episodeId":"episode-1"',
				'"episodeId":"episode-X"',
			);
			expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(raw));
			writeFileSync(events, tampered, "utf8");

			expect(() =>
				appendEpisodeOutcome({ home, episode: episode("episode-3") }),
			).toThrow(/event hash chain is broken/);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a checkpoint mismatch falls back to full verification instead of trusting the cached tail", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-cache-checkpoint-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("episode-1") });
			appendEpisodeOutcome({ home, episode: episode("episode-2") });
			const paths = evolutionStorePaths(home);
			const offset = statSync(paths.events).size;
			writeFileSync(
				paths.checkpoint,
				`${JSON.stringify(
					{
						version: 1,
						sequence: 2,
						hash: "f".repeat(64),
						offset,
					},
					null,
					2,
				)}\n`,
				"utf8",
			);

			appendEpisodeOutcome({ home, episode: episode("episode-3") });
			expect(
				readEpisodeOutcomes({ home }).map((item) => item.episodeId),
			).toEqual(["episode-1", "episode-2", "episode-3"]);
			const repaired = JSON.parse(
				readFileSync(paths.checkpoint, "utf8"),
			) as { sequence: number; hash: string; offset: number };
			expect(repaired.sequence).toBe(3);
			expect(repaired.hash).not.toBe("f".repeat(64));
			expect(repaired.offset).toBe(statSync(paths.events).size);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("readEpisodeOutcomes cache", () => {
	test("serves repeat reads and appends without losing or reordering episodes", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-outcome-cache-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("a") });
			appendEpisodeOutcome({ home, episode: episode("b") });
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["a", "b"]);
			// Same file: served from the cache, still a fresh array the caller may mutate.
			const again = readEpisodeOutcomes({ home });
			again.pop();
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["a", "b"]);
			// Appended: only the tail is verified, result is complete and in order.
			appendEpisodeOutcome({ home, episode: episode("c") });
			expect(readEpisodeOutcomes({ home }).map((e) => e.episodeId)).toEqual(["a", "b", "c"]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a log rewritten in place after a cached read is fully re-verified", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-outcome-tamper-"));
		try {
			appendEpisodeOutcome({ home, episode: episode("episode-1") });
			appendEpisodeOutcome({ home, episode: episode("episode-2") });
			readEpisodeOutcomes({ home });
			const { events } = evolutionStorePaths(home);
			const raw = readFileSync(events, "utf8");
			writeFileSync(events, raw.replace('"episodeId":"episode-1"', '"episodeId":"episode-X"'), "utf8");
			expect(() => readEpisodeOutcomes({ home })).toThrow(/event hash chain is broken/);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
