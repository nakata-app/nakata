import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome, evolutionStorePaths, readEpisodeOutcomes } from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(episodeId: string): EpisodeOutcome {
  return {
    version: 1,
    episodeId,
    sessionId: "canonical-log-session",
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

describe("evolution event-log canonicality", () => {
  test("rejects an empty frame inserted between otherwise valid hash-linked frames", () => {
    const home = mkdtempSync(join(tmpdir(), "evolution-empty-frame-"));
    try {
      appendEpisodeOutcome({ home, episode: episode("episode-1") });
      appendEpisodeOutcome({ home, episode: episode("episode-2") });
      const events = evolutionStorePaths(home).events;
      const raw = readFileSync(events, "utf8");
      const boundary = raw.indexOf("\n") + 1;
      writeFileSync(events, `${raw.slice(0, boundary)}\n${raw.slice(boundary)}`);

      expect(() => readEpisodeOutcomes({ home })).toThrow(/event frame is empty/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("still truncates an incomplete trailing frame before the next durable append", () => {
    const home = mkdtempSync(join(tmpdir(), "evolution-trailing-frame-"));
    try {
      appendEpisodeOutcome({ home, episode: episode("episode-1") });
      appendFileSync(evolutionStorePaths(home).events, '{"version":1');

      appendEpisodeOutcome({ home, episode: episode("episode-2") });
      expect(readEpisodeOutcomes({ home }).map((item) => item.episodeId)).toEqual(["episode-1", "episode-2"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
