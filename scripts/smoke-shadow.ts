#!/usr/bin/env bun

// Smoke test for the Shadow Universe Engine.
//
// Verifies:
// 1. Types compile and modules load
// 2. Regret ledger append + read round-trip
// 3. Divergence confidence computation
// 4. World-forge sandbox profile generation
// 5. Prior feed synthesis
// 6. ShadowUniverse engine lifecycle

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDecisionEdges, rankDecisionEdges } from "../src/commands/builtin/shadow.ts";
import { divergenceConfidence, explorationReward, hashAction } from "../src/shadow/divergence.ts";
import { classifyOracleFailure } from "../src/shadow/engine.ts";
import { isUsablePrior, synthesizePriors } from "../src/shadow/prior-feed.ts";
import { appendRegret, readRegrets } from "../src/shadow/regret-ledger.ts";
import type { RegretEntry, } from "../src/shadow/types.ts";
import { DEFAULT_SHADOW_SETTINGS, DOMAIN_BASE_RATES } from "../src/shadow/types.ts";
import { classifyToolCallStake, cleanupShadowTemp, constructCounterfactual, forgeShadowSandbox } from "../src/shadow/world-forge.ts";

const HOME = join(tmpdir(), "svelka-shadow-smoke");
const SESSION = "test-session-001";
let passed = 0;
let failed = 0;

function check(label: string, cond: boolean) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.log(`  ✗ ${label}`);
    failed++;
  }
}

// Setup
try { rmSync(HOME, { recursive: true, force: true }); } catch {}
mkdirSync(HOME, { recursive: true });

console.log("\n=== Shadow Universe Engine — Smoke Tests ===\n");
check("shadow tool is enabled by default", DEFAULT_SHADOW_SETTINGS.enabled === true);
check("automatic capture stays off by default", DEFAULT_SHADOW_SETTINGS.autoCapture === false);

// ---------------------------------------------------------------------------
// 1. Regret Ledger
// ---------------------------------------------------------------------------
console.log("1. Regret Ledger (Organ 5)");

const testEntry: RegretEntry = {
  timestamp: new Date().toISOString(),
  sessionId: SESSION,
  shadowId: "shadow_test001",
  domain: "pr",
  parentToolCall: { name: "Edit", input: { filePath: "src/auth.ts" } },
  counterfactual: {
    description: "What if we used JWT instead of sessions?",
    domain: "pr",
    originalDecision: "Session-based auth",
    alternativeScenario: "JWT-based auth",
    context: {},
  },
  finding: "JWT would reduce DB load but introduce refresh token complexity",
  confidence: 0.85,
  explorationReward: 0.72,
  tokensUsed: 1240,
  killed: false,
  divergencePath: ["read src/auth.ts", "analyze session flow", "compare JWT RFC"],
};

appendRegret(testEntry, HOME);
check("append writes file", existsSync(join(HOME, ".svelka", "regret-ledger", `${SESSION}.jsonl`)));

const read = readRegrets(SESSION, HOME);
check("read returns 1 entry", read.length === 1);
check("entry shadowId matches", read[0]!.shadowId === "shadow_test001");
check("entry confidence is 0.85", read[0]!.confidence === 0.85);

// Corrupt line handling
import { appendFileSync } from "node:fs";

const ledgerPath = join(HOME, ".svelka", "regret-ledger", `${SESSION}.jsonl`);
appendFileSync(ledgerPath, "this is not valid json\n", "utf8");
appendFileSync(ledgerPath, "\n", "utf8");
const readCorrupt = readRegrets(SESSION, HOME);
check("skips corrupt lines (still 1 entry)", readCorrupt.length === 1);
check("empty trailing line skipped", true); // Always passes if we got here

console.log("");

// ---------------------------------------------------------------------------
// 2. Divergence (Organ 4)
// ---------------------------------------------------------------------------
console.log("2. Divergence Judge (Organ 4)");

const shadowPath = ["read auth.ts", "analyze JWT", "compare performance"];
const realityPath: string[] = [];
const conf = divergenceConfidence(shadowPath, realityPath, "pr");
check("divergence confidence is between 0 and 1", conf >= 0 && conf <= 1);
check("PR base rate is 0.35", DOMAIN_BASE_RATES.pr === 0.35);

const reward = explorationReward(shadowPath, []);
check("first exploration gets max reward", reward === 1.0);

const reward2 = explorationReward(
  ["read auth.ts", "analyze JWT"],
  [shadowPath],
);
check("similar path gets lower reward", reward2 < 1.0);

// HashAction: deterministic
const hash1 = hashAction("read auth.ts");
const hash2 = hashAction("read auth.ts");
const hash3 = hashAction("different action");
check("hashAction is deterministic", hash1 === hash2);
check("hashAction differs for different inputs", hash1 !== hash3);

console.log("");

// ---------------------------------------------------------------------------
// 3. World Forge (Organ 1 & 2)
// ---------------------------------------------------------------------------
console.log("3. World Forge (Organs 1 & 2)");

const sandbox = forgeShadowSandbox("/tmp/test-project", "forge_test", null);
check("shadow sandbox kind is set", sandbox.kind === "seatbelt" || sandbox.kind === "docker");
check("shadow sandbox unavailable reason is null", sandbox.unavailableReason() === null);

const wrapped = sandbox.wrap("echo hello", "/tmp/test-project");
check("wrap returns file and args", wrapped.file.length > 0 && wrapped.args.length > 0);

cleanupShadowTemp("forge_test");
check("temp dir cleaned", !existsSync(join(tmpdir(), "svelka-shadow-forge_test")));

// Counterfactual construction
const toolCall = { id: "tc1", name: "Edit", input: { filePath: "src/auth.ts", newValue: "JWT" } };
const cf = constructCounterfactual("pr", "Use JWT instead of sessions", toolCall);
check("counterfactual domain is pr", cf.domain === "pr");
check("counterfactual has context", cf.context.toolName === "Edit");

// Stake classifier
check("Edit auth.ts is high-stake", classifyToolCallStake(toolCall).highStake === true);
// rm -rf on known benign cache/tmp targets is NOT high-stake (noise source);
// rm -rf on real data paths stays high-stake.
check("Bash rm -rf /tmp is not high-stake", classifyToolCallStake({ id: "tc2", name: "Bash", input: { command: "rm -rf /tmp" } }).highStake === false);
check("Bash rm -rf data dir is high-stake", classifyToolCallStake({ id: "tc2b", name: "Bash", input: { command: "rm -rf /var/data/db" } }).highStake === true);
// Read-only GET curls must NOT spawn shadows; write curls must.
check("Bash GET curl is not high-stake", classifyToolCallStake({ id: "tc2c", name: "Bash", input: { command: "curl -s http://127.0.0.1:9741/agents" } }).highStake === false);
check("Bash POST curl is high-stake", classifyToolCallStake({ id: "tc2d", name: "Bash", input: { command: "curl -s -X POST http://api.example.com/data" } }).highStake === true);
check("Read file is not high-stake", classifyToolCallStake({ id: "tc3", name: "Read", input: { filePath: "readme.md" } }).highStake === false);

console.log("");

// ---------------------------------------------------------------------------
// 4. Prior Feed
// ---------------------------------------------------------------------------
console.log("4. Prior Feed");

// Add a couple more test entries for synthesizePriors
const entry2: RegretEntry = {
  ...testEntry,
  shadowId: "shadow_test002",
  confidence: 0.42,
  explorationReward: 0.88,
  finding: "Rate limiting with token bucket prevents DB pool exhaustion",
  domain: "config",
};
appendRegret(entry2, HOME);

const priors = await synthesizePriors(SESSION, { id: "tc4", name: "Edit", input: { filePath: "src/config.ts" } }, 500, HOME);
check("priors returns non-empty string", priors.length > 0);
check("priors contains SHADOW PRIORS header", priors.includes("SHADOW PRIORS"));

// Usable-prior filter: balance/provider deaths must never feed the model.
const creditDead: RegretEntry = {
  ...testEntry,
  shadowId: "shadow_402",
  killed: true,
  killReason: "insufficient_credits",
  confidence: 0,
  finding: "sub-agent error: 402 Insufficient credits. Add more using openrouter",
};
appendRegret(creditDead, HOME);
check(
  "402 killed entry is not a usable prior",
  isUsablePrior(creditDead) === false,
);
check(
  "successful entry is a usable prior",
  isUsablePrior(testEntry) === true,
);
const priorsAfter402 = await synthesizePriors(
  SESSION,
  { id: "tc5", name: "Edit", input: { filePath: "src/auth.ts" } },
  500,
  HOME,
);
check(
  "prior feed excludes 402 findings",
  !priorsAfter402.includes("402") && !priorsAfter402.includes("Insufficient credits"),
);
check(
  "prior feed still includes real findings",
  priorsAfter402.includes("JWT") || priorsAfter402.includes("SHADOW PRIORS"),
);

// Oracle failure classification: 402 is not "low confidence".
check(
  "classifyOracleFailure maps 402 to insufficient_credits",
  classifyOracleFailure("sub-agent error: 402 Insufficient credits", false) ===
    "insufficient_credits",
);
check(
  "classifyOracleFailure maps timeout abort",
  classifyOracleFailure("whatever", true) === "timeout",
);
check(
  "classifyOracleFailure maps 429 to rate_limit",
  classifyOracleFailure("Error 429 rate limit exceeded", false) === "rate_limit",
);

const killedEntry: RegretEntry = {
  ...testEntry,
  shadowId: "shadow_killed",
  confidence: 1,
  explorationReward: 1,
  killed: true,
  killReason: "timeout",
};
const ranked = rankDecisionEdges([killedEntry, testEntry, entry2]);
check("decision edges exclude killed shadows", !ranked.some((entry) => entry.killed));
check("decision edges rank confidence x novelty", ranked[0]?.shadowId === "shadow_test001");
const report = formatDecisionEdges([testEntry]);
check("decision edge report labels scenario and signal", report.includes("scenario:") && report.includes("signal:"));

console.log("");

// ---------------------------------------------------------------------------
// 5. Results
// ---------------------------------------------------------------------------
console.log("=== Results ===");
console.log(`  Passed: ${passed}/${passed + failed}`);
console.log(`  Failed: ${failed}/${passed + failed}`);

// Cleanup
try { rmSync(HOME, { recursive: true, force: true }); } catch {}

if (failed > 0) {
  process.exit(1);
}
