import { describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendEpisodeOutcome,
	evolutionStorePaths,
	readEpisodeOutcomes,
	readRecentEpisodeOutcomes,
} from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(episodeId: string, stopReason = "completed"): EpisodeOutcome {
	return {
		version: 1,
		episodeId,
		sessionId: "recent-tail-session",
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
		stopReason,
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "VERIFIED",
		startedAt: "2026-10-01T00:00:00.000Z",
		finishedAt: "2026-10-01T00:00:01.000Z",
	};
}

function withHome(run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "evolution-recent-tail-"));
	try {
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

describe("readRecentEpisodeOutcomes", () => {
	test("returns exact last N episodes across multi-chunk and multi-byte UTF-8 payloads", () => {
		withHome((home) => {
			// Each payload > 35 KiB so 8 episodes span multiple 64 KiB reverse scan chunks
			const bigReason = `türkçe-日本語-🚀-${"a".repeat(36_000)}`;
			for (let i = 1; i <= 8; i++) {
				appendEpisodeOutcome({
					home,
					episode: episode(`ep-${i}`, `${i}:${bigReason}`),
				});
			}

			expect(
				readRecentEpisodeOutcomes({ home, limit: 3 }).map((e) => e.episodeId),
			).toEqual(["ep-6", "ep-7", "ep-8"]);
			expect(
				readRecentEpisodeOutcomes({ home, limit: 1 }).map((e) => e.episodeId),
			).toEqual(["ep-8"]);
			expect(
				readRecentEpisodeOutcomes({ home, limit: 50 }).map((e) => e.episodeId),
			).toEqual(["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6", "ep-7", "ep-8"]);
			expect(readRecentEpisodeOutcomes({ home, limit: 0 })).toEqual([]);
		});
	});

	test("reflects warm appends and ignores incomplete trailing frame", () => {
		withHome((home) => {
			for (let i = 1; i <= 10; i++) {
				appendEpisodeOutcome({ home, episode: episode(`ep-${i}`) });
			}
			expect(
				readRecentEpisodeOutcomes({ home, limit: 2 }).map((e) => e.episodeId),
			).toEqual(["ep-9", "ep-10"]);

			appendEpisodeOutcome({ home, episode: episode("ep-11") });
			expect(
				readRecentEpisodeOutcomes({ home, limit: 2 }).map((e) => e.episodeId),
			).toEqual(["ep-10", "ep-11"]);

			appendFileSync(evolutionStorePaths(home).events, '{"version":1,"sequence":12');
			expect(
				readRecentEpisodeOutcomes({ home, limit: 3 }).map((e) => e.episodeId),
			).toEqual(["ep-9", "ep-10", "ep-11"]);
		});
	});

	test("fails closed on tail tamper and falls back to full verification on checkpoint mismatch or loss", () => {
		withHome((home) => {
			// Make frames large enough so limit=2 does not reach byte 0.
			const pad = "z".repeat(40_000);
			for (let i = 1; i <= 5; i++) {
				appendEpisodeOutcome({ home, episode: episode(`ep-${i}`, pad) });
			}
			const paths = evolutionStorePaths(home);
			const orig = readFileSync(paths.events, "utf8");

			// Tampering a frame inside the tail window throws immediately.
			writeFileSync(paths.events, orig.replace('"ep-5"', '"ep-X"'), "utf8");
			expect(() => readRecentEpisodeOutcomes({ home, limit: 2 })).toThrow(
				/event hash chain is broken/,
			);

			// Restore valid log, corrupt checkpoint hash -> falls back to full verification and succeeds.
			writeFileSync(paths.events, orig, "utf8");
			const offset = statSync(paths.events).size;
			writeFileSync(
				paths.checkpoint,
				JSON.stringify({ version: 1, sequence: 5, hash: "f".repeat(64), offset }),
				"utf8",
			);
			expect(
				readRecentEpisodeOutcomes({ home, limit: 2 }).map((e) => e.episodeId),
			).toEqual(["ep-4", "ep-5"]);

			// Missing checkpoint + mid-file tamper -> fallback full verification catches tamper.
			unlinkSync(paths.checkpoint);
			writeFileSync(paths.events, orig.replace('"ep-1"', '"ep-Y"'), "utf8");
			expect(() => readRecentEpisodeOutcomes({ home, limit: 2 })).toThrow(
				/event hash chain is broken/,
			);
		});
	});

	test("rejects empty frames in tail and refuses symlinks and oversized checkpoints", () => {
		withHome((home) => {
			appendEpisodeOutcome({ home, episode: episode("ep-1") });
			appendEpisodeOutcome({ home, episode: episode("ep-2") });
			const paths = evolutionStorePaths(home);
			const orig = readFileSync(paths.events, "utf8");

			// Empty line between frames
			const nl = orig.indexOf("\n") + 1;
			writeFileSync(paths.events, `${orig.slice(0, nl)}\n${orig.slice(nl)}`, "utf8");
			expect(() => readRecentEpisodeOutcomes({ home, limit: 2 })).toThrow(
				/event frame is empty/,
			);

			// Oversized checkpoint
			writeFileSync(paths.events, orig, "utf8");
			writeFileSync(paths.checkpoint, "x".repeat(16 * 1024 + 1), "utf8");
			expect(() => readRecentEpisodeOutcomes({ home, limit: 2 })).toThrow(
				/checkpoint exceeds 16 KiB/,
			);
			expect(() => readEpisodeOutcomes({ home })).toThrow(/checkpoint exceeds 16 KiB/);

			// Symlinked episodes.jsonl
			const target = join(home, "outside-events.jsonl");
			writeFileSync(target, orig, "utf8");
			unlinkSync(paths.events);
			symlinkSync(target, paths.events);
			expect(() => readRecentEpisodeOutcomes({ home, limit: 2 })).toThrow(
				/evolution store refuses symlink/,
			);
		});
	});

	test("warm appends preserve exact episode set without O(N) Map regression", () => {
		withHome((home) => {
			for (let i = 1; i <= 25; i++) {
				appendEpisodeOutcome({ home, episode: episode(`warm-${i}`) });
			}
			// Duplicate append must still return original sanitized episode without duplicating.
			const dup = appendEpisodeOutcome({ home, episode: episode("warm-10") });
			expect(dup.episodeId).toBe("warm-10");
			expect(readEpisodeOutcomes({ home })).toHaveLength(25);
			expect(
				readRecentEpisodeOutcomes({ home, limit: 5 }).map((e) => e.episodeId),
			).toEqual(["warm-21", "warm-22", "warm-23", "warm-24", "warm-25"]);
		});
	});
});
