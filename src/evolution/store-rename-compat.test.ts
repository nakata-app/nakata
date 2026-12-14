import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome, evolutionStorePaths, readEpisodeOutcomes } from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(id: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "rename-compat",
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
		startedAt: "2026-09-29T00:00:00.000Z",
		finishedAt: "2026-09-29T00:00:01.000Z",
	};
}

describe("evolution rename compatibility", () => {
	test("accepts only the ~/.svelka -> ~/.nakata compatibility alias", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-nakata-alias-"));
		try {
			mkdirSync(join(home, ".nakata"));
			symlinkSync(".nakata", join(home, ".svelka"), "dir");
			appendEpisodeOutcome({ home, episode: episode("alias-ok") });
			expect(evolutionStorePaths(home).dir).toBe(join(home, ".nakata", "evolution"));
			expect(readEpisodeOutcomes({ home }).map((item) => item.episodeId)).toEqual(["alias-ok"]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("still refuses an arbitrary symlinked legacy state root", () => {
		const home = mkdtempSync(join(tmpdir(), "evolution-bad-alias-"));
		const outside = mkdtempSync(join(tmpdir(), "evolution-outside-"));
		try {
			symlinkSync(outside, join(home, ".svelka"), "dir");
			expect(() => appendEpisodeOutcome({ home, episode: episode("blocked") }))
				.toThrow(/evolution store refuses symlink/);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
