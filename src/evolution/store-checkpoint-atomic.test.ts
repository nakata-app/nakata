import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome, evolutionStorePaths } from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(): EpisodeOutcome {
  return {
    version: 1,
    episodeId: "checkpoint-atomic-episode",
    sessionId: "checkpoint-atomic-session",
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

test("failed checkpoint rename does not strand a temporary checkpoint file", () => {
  const home = mkdtempSync(join(tmpdir(), "evolution-checkpoint-atomic-"));
  try {
    const paths = evolutionStorePaths(home);
    mkdirSync(paths.dir, { recursive: true });
    mkdirSync(paths.checkpoint);

    expect(() => appendEpisodeOutcome({ home, episode: episode() })).toThrow();
    const leftovers = readdirSync(paths.dir).filter((name) => name.startsWith("checkpoint.json.") && name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
