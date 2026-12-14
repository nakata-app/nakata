#!/usr/bin/env bun
// Smoke test: src/utils/envUtils.ts
// envUtils is the env/auth gating layer: 150+ callers, used on hot paths.
// Wrong behavior here means wrong config dir (data corruption), auth bypass
// (isBareMode false-negative), or mis-routed Vertex model (wrong region).
// All functions are pure or env-gated, so we manipulate process.env and
// reset afterwards. No network, no disk.

import {
  getAWSRegion,
  getConfigHomeDir,
  getDefaultVertexRegion,
  getTeamsDir,
  getVertexRegionForModel,
  hasNodeOption,
  isBareMode,
  isEnvDefinedFalsy,
  isEnvTruthy,
  parseEnvVars,
  shouldMaintainProjectWorkingDir,
} from "../src/utils/envUtils.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean): void {
  if (cond) {
    pass++;
    process.stderr.write(`  ok   ${name}\n`);
  } else {
    fail++;
    process.stderr.write(`  FAIL ${name}\n`);
  }
}

// Helper: run fn with env vars temporarily overridden, then restore.
function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    // Clear the memoize cache so the next test starts fresh.
    getConfigHomeDir.cache.clear?.();
  }
}

function main(): void {
  // ── isEnvTruthy ──────────────────────────────────────────────────────────────
  check("isEnvTruthy: undefined -> false", !isEnvTruthy(undefined));
  check("isEnvTruthy: empty string -> false", !isEnvTruthy(""));
  check("isEnvTruthy: false bool -> false", !isEnvTruthy(false));
  check("isEnvTruthy: true bool -> true", isEnvTruthy(true));
  check("isEnvTruthy: '1' -> true", isEnvTruthy("1"));
  check("isEnvTruthy: 'true' -> true", isEnvTruthy("true"));
  check("isEnvTruthy: 'yes' -> true", isEnvTruthy("yes"));
  check("isEnvTruthy: 'on' -> true", isEnvTruthy("on"));
  check("isEnvTruthy: 'TRUE' (uppercase) -> true", isEnvTruthy("TRUE"));
  check("isEnvTruthy: '  true  ' (padded) -> true", isEnvTruthy("  true  "));
  check("isEnvTruthy: 'enabled' -> false (not in list)", !isEnvTruthy("enabled"));

  // ── isEnvDefinedFalsy ────────────────────────────────────────────────────────
  check("isEnvDefinedFalsy: undefined -> false (not defined)", !isEnvDefinedFalsy(undefined));
  check("isEnvDefinedFalsy: '0' -> true", isEnvDefinedFalsy("0"));
  check("isEnvDefinedFalsy: 'false' -> true", isEnvDefinedFalsy("false"));
  check("isEnvDefinedFalsy: 'no' -> true", isEnvDefinedFalsy("no"));
  check("isEnvDefinedFalsy: 'off' -> true", isEnvDefinedFalsy("off"));
  check("isEnvDefinedFalsy: 'FALSE' (uppercase) -> true", isEnvDefinedFalsy("FALSE"));
  check("isEnvDefinedFalsy: false bool -> true", isEnvDefinedFalsy(false));
  check("isEnvDefinedFalsy: true bool -> false", !isEnvDefinedFalsy(true));
  check("isEnvDefinedFalsy: '1' -> false (truthy, not falsy)", !isEnvDefinedFalsy("1"));
  check("isEnvDefinedFalsy: empty string -> false (empty is not in falsy list)", !isEnvDefinedFalsy(""));

  // ── getConfigHomeDir: env var precedence ──────────────────────────────────────
  check(
    "getConfigHomeDir: SVELKA_CONFIG_DIR is used when set",
    withEnv(
      { SVELKA_CONFIG_DIR: "/custom/svelka" },
      () => getConfigHomeDir() === "/custom/svelka",
    ),
  );

  check(
    "getConfigHomeDir: defaults to ~/.nakata when the var is unset",
    withEnv({ SVELKA_CONFIG_DIR: undefined }, () => {
      const result = getConfigHomeDir();
      return result.endsWith("/.nakata");
    }),
  );

  // ── getTeamsDir ───────────────────────────────────────────────────────────────
  check(
    "getTeamsDir: appended 'teams' under config home",
    withEnv({ SVELKA_CONFIG_DIR: "/base" }, () =>
      getTeamsDir() === "/base/teams",
    ),
  );

  // ── parseEnvVars ──────────────────────────────────────────────────────────────
  check("parseEnvVars: undefined input -> empty object", (() => {
    const r = parseEnvVars(undefined);
    return Object.keys(r).length === 0;
  })());

  check("parseEnvVars: single KEY=VALUE pair", (() => {
    const r = parseEnvVars(["FOO=bar"]);
    return r["FOO"] === "bar";
  })());

  check("parseEnvVars: value with '=' inside preserved", (() => {
    const r = parseEnvVars(["URL=http://x.com/path?a=1"]);
    return r["URL"] === "http://x.com/path?a=1";
  })());

  check("parseEnvVars: multiple pairs parsed independently", (() => {
    const r = parseEnvVars(["A=1", "B=2"]);
    return r["A"] === "1" && r["B"] === "2";
  })());

  check("parseEnvVars: missing '=' throws", (() => {
    try {
      parseEnvVars(["NOEQUALSSIGN"]);
      return false;
    } catch {
      return true;
    }
  })());

  check("parseEnvVars: empty string key throws", (() => {
    try {
      parseEnvVars(["=value"]);
      return false;
    } catch {
      return true;
    }
  })());

  check("parseEnvVars: empty value (KEY=) is allowed", (() => {
    const r = parseEnvVars(["EMPTY="]);
    return r["EMPTY"] === "";
  })());

  // ── hasNodeOption ─────────────────────────────────────────────────────────────
  check(
    "hasNodeOption: returns false when NODE_OPTIONS unset",
    withEnv({ NODE_OPTIONS: undefined }, () => !hasNodeOption("--max-old-space-size=4096")),
  );

  check(
    "hasNodeOption: finds exact flag in NODE_OPTIONS",
    withEnv({ NODE_OPTIONS: "--max-old-space-size=4096 --expose-gc" }, () =>
      hasNodeOption("--max-old-space-size=4096"),
    ),
  );

  check(
    "hasNodeOption: does not partial-match substring",
    withEnv({ NODE_OPTIONS: "--expose-gc" }, () => !hasNodeOption("--gc")),
  );

  // ── isBareMode ────────────────────────────────────────────────────────────────
  check(
    "isBareMode: false when SVELKA_SIMPLE unset and --bare not in argv",
    withEnv({ SVELKA_SIMPLE: undefined }, () => {
      const original = process.argv.slice();
      process.argv = process.argv.filter((a) => a !== "--bare");
      const result = !isBareMode();
      process.argv = original;
      return result;
    }),
  );

  check(
    "isBareMode: true when SVELKA_SIMPLE=1",
    withEnv({ SVELKA_SIMPLE: "1" }, () => isBareMode()),
  );

  // ── getAWSRegion ──────────────────────────────────────────────────────────────
  check(
    "getAWSRegion: returns AWS_REGION when set",
    withEnv({ AWS_REGION: "eu-west-1", AWS_DEFAULT_REGION: undefined }, () =>
      getAWSRegion() === "eu-west-1",
    ),
  );

  check(
    "getAWSRegion: falls back to AWS_DEFAULT_REGION",
    withEnv({ AWS_REGION: undefined, AWS_DEFAULT_REGION: "ap-northeast-1" }, () =>
      getAWSRegion() === "ap-northeast-1",
    ),
  );

  check(
    "getAWSRegion: defaults to us-east-1 when neither set",
    withEnv({ AWS_REGION: undefined, AWS_DEFAULT_REGION: undefined }, () =>
      getAWSRegion() === "us-east-1",
    ),
  );

  // ── getDefaultVertexRegion ────────────────────────────────────────────────────
  check(
    "getDefaultVertexRegion: returns CLOUD_ML_REGION when set",
    withEnv({ CLOUD_ML_REGION: "europe-west4" }, () =>
      getDefaultVertexRegion() === "europe-west4",
    ),
  );

  check(
    "getDefaultVertexRegion: defaults to us-east5 when unset",
    withEnv({ CLOUD_ML_REGION: undefined }, () =>
      getDefaultVertexRegion() === "us-east5",
    ),
  );

  // ── getVertexRegionForModel ───────────────────────────────────────────────────
  check(
    "getVertexRegionForModel: undefined model -> default region",
    withEnv({ CLOUD_ML_REGION: "us-east5" }, () => {
      const r = getVertexRegionForModel(undefined);
      return r === "us-east5";
    }),
  );

  check(
    "getVertexRegionForModel: claude-sonnet-4-6 matched by prefix",
    withEnv(
      { VERTEX_REGION_CLAUDE_4_6_SONNET: "us-central1", CLOUD_ML_REGION: undefined },
      () => getVertexRegionForModel("claude-sonnet-4-6") === "us-central1",
    ),
  );

  check(
    "getVertexRegionForModel: claude-opus-4-1 matched (more specific before claude-opus-4)",
    withEnv(
      {
        VERTEX_REGION_CLAUDE_4_1_OPUS: "us-east1",
        VERTEX_REGION_CLAUDE_4_0_OPUS: "eu-west1",
        CLOUD_ML_REGION: undefined,
      },
      () => getVertexRegionForModel("claude-opus-4-1-20251201") === "us-east1",
    ),
  );

  check(
    "getVertexRegionForModel: unknown model -> default region fallback",
    withEnv({ CLOUD_ML_REGION: "us-east5" }, () =>
      getVertexRegionForModel("gpt-5-turbo") === "us-east5",
    ),
  );

  // ── shouldMaintainProjectWorkingDir ───────────────────────────────────────────
  check(
    "shouldMaintainProjectWorkingDir: false when env unset",
    withEnv({ SVELKA_BASH_MAINTAIN_PROJECT_WORKING_DIR: undefined }, () =>
      !shouldMaintainProjectWorkingDir(),
    ),
  );

  check(
    "shouldMaintainProjectWorkingDir: true when env=1",
    withEnv({ SVELKA_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" }, () =>
      shouldMaintainProjectWorkingDir(),
    ),
  );

  // ── Summary ───────────────────────────────────────────────────────────────────
  process.stdout.write(`${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
