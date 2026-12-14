// World Forge, Organ 1 (Decision Tap) + Organ 2 (Universe Photographer).
//
// Two jobs:
// 1. Build the shadow sandbox profile, STRICTER than the parent sandbox
// 2. Produce domain-specific counterfactual prompts

import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxSpec, SandboxKind } from "../sandbox/index.ts";
import type { Counterfactual, ShadowDomain } from "./types.ts";
import type { ToolCall } from "../types/core.ts";
import { findExecutable } from "../utils/executable.ts";

// ---------------------------------------------------------------------------
// Shadow sandbox factory
// ---------------------------------------------------------------------------

/** Per-shadow temp root. */
export function shadowTempDir(shadowId: string): string {
  return join(tmpdir(), `svelka-shadow-${shadowId}`);
}

/**
 * Shadow sandbox profile, always STRICTER than the parent:
 * - Network is NEVER allowed (even if the parent allows it)
 * - Write permission ONLY inside /tmp/svelka-shadow-<id>/
 * - Proje dizini read-only mount
 * - Seatbelt: sub-process fork engellenir
 * - Docker: no-new-privileges, all capabilities dropped
 *
 * FAIL-CLOSED: if the shadow sandbox cannot be built, the shadow is NOT RUN, an error is returned.
 */
export function forgeShadowSandbox(
  parentCwd: string,
  shadowId: string,
  parentSandbox: SandboxSpec | null,
): SandboxSpec {
  const tempDir = shadowTempDir(shadowId);
  mkdirSync(tempDir, { recursive: true });

  const kind: SandboxKind =
    parentSandbox?.kind ?? (process.platform === "darwin" ? "seatbelt" : "docker");

  if (kind === "seatbelt") {
    return forgeSeatbeltShadow(parentCwd, tempDir);
  }
  return forgeDockerShadow(parentCwd, tempDir);
}

/**
 * Seatbelt shadow: allow default, deny file-write* globally,
 * allow writes ONLY to the shadow temp dir + stdio devices.
 * Deny network. Deny process-fork.
 */
function forgeSeatbeltShadow(_parentCwd: string, tempDir: string): SandboxSpec {
  // Note: we do NOT grant write access to the project dir, only the shadow temp dir.
  // This guarantees the shadow can never mutate the real project.
  const td = realOrSelf(tempDir);
  const sbpl = buildShadowSeatbeltProfile(td);

  return {
    kind: "seatbelt",
    unavailableReason: () => {
      if (process.platform !== "darwin") return "Seatbelt requires macOS";
      if (!existsSync("/usr/bin/sandbox-exec")) return "sandbox-exec not found";
      return null;
    },
    wrap: (script: string, _cwd: string) => ({
      file: "/usr/bin/sandbox-exec",
      args: ["-p", sbpl, "/bin/bash", "-c", script],
    }),
  };
}

/** Build the shadow SBPL profile. */
function buildShadowSeatbeltProfile(tempDir: string): string {
  const quote = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  const lines = [
    "(version 1)",
    "(allow default)",
    "",
    "; SHADOW UNIVERSE, write permission ONLY in the shadow temp dir + stdio.",
    "(deny file-write*)",
    `(allow file-write*`,
    `    (subpath "${quote(tempDir)}")`,
    '    (literal "/dev/null")',
    '    (literal "/dev/stdout")',
    '    (literal "/dev/stderr")',
    '    (literal "/dev/dtracehelper")',
    '    (subpath "/dev/fd")',
    '    (regex #"^/dev/tty")',
    ")",
    "",
    "; NO network, the shadow universe cannot reach the outside world.",
    "(deny network*)",
    "",
    "; NO sub-process fork, prevents sandbox escape.",
    "(deny process-fork)",
  ];

  return lines.join("\n") + "\n";
}

/**
 * Docker shadow: bind-mount project dir READ-ONLY, shadow temp dir writable,
 * no network, no-new-privileges, all capabilities dropped.
 */
function forgeDockerShadow(parentCwd: string, tempDir: string): SandboxSpec {
  const cwd = realOrSelf(parentCwd);

  return {
    kind: "docker",
    unavailableReason: () => {
      const found = findExecutable("docker") ??
        ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"].find((p) => existsSync(p));
      if (!found) return "docker binary not found";
      return null;
    },
    wrap: (script: string, _cwd: string) => {
      const dockerBin =
        findExecutable("docker") ??
        ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"].find((p) => existsSync(p)) ??
        "docker";

      return {
        file: dockerBin,
        args: [
          "run", "--rm", "-i",
          // Project dir: READ-ONLY
          "-v", `${cwd}:${cwd}:ro`,
          // Shadow temp dir: writable
          "-v", `${tempDir}:${tempDir}`,
          "-w", cwd,
          "--network", "none",
          "--security-opt", "no-new-privileges",
          "--cap-drop", "ALL",
          "node:20-slim",
          "/bin/bash", "-c", script,
        ],
      };
    },
  };
}

function realOrSelf(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

// ---------------------------------------------------------------------------
// Counterfactual prompt factory
// ---------------------------------------------------------------------------

/** Domain-specific prompt templates. */
const COUNTERFACTUAL_TEMPLATES: Record<ShadowDomain, (desc: string, original: string, alternative: string) => string> = {
  pr: (desc, orig, alt) =>
    `[COUNTERFACTUAL PR EXPLORATION]
Original decision: ${orig}
What if instead: ${alt}
Context: ${desc}

You are a SHADOW agent exploring a counterfactual code path. The main agent chose one approach;
you must explore the ALTERNATIVE and find what would have happened differently.
Focus on:
- Security vulnerabilities the alternative path might introduce
- Performance regressions or improvements
- Edge cases the original decision misses
- Integration points that break with the alternative

You run in a STRICT sandbox: no network, no file writes outside /tmp, project files read-only.
Report your findings concisely.`,

  config: (desc, orig, alt) =>
    `[COUNTERFACTUAL CONFIG EXPLORATION]
Original config: ${orig}
What if instead: ${alt}
Context: ${desc}

You are a SHADOW agent exploring a counterfactual configuration decision.
Analyze the alternative configuration and predict its operational impact:
- Resource consumption changes (CPU, memory, disk, network)
- Failure modes under load/edge conditions
- Interaction effects with other config values
- Rollback difficulty if this goes wrong

You run in a STRICT sandbox: no network, no file writes outside /tmp.
Report your findings concisely.`,

  pricing: (desc, orig, alt) =>
    `[COUNTERFACTUAL PRICING EXPLORATION]
Original pricing: ${orig}
What if instead: ${alt}
Context: ${desc}

You are a SHADOW agent exploring a counterfactual pricing decision.
Model the alternative pricing strategy:
- Revenue impact (unit economics, volume elasticity)
- Competitive response scenarios
- Customer segmentation effects
- Churn/retention implications
- Implementation complexity

You run in a STRICT sandbox: no network, no file writes outside /tmp.
Report your findings concisely.`,

  market: (desc, orig, alt) =>
    `[COUNTERFACTUAL MARKET EXPLORATION]
Original market decision: ${orig}
What if instead: ${alt}
Context: ${desc}

You are a SHADOW agent exploring a counterfactual market decision.
Simulate the alternative market strategy:
- Market penetration trajectory
- Competitor counter-moves
- Resource requirements
- Brand/reputation effects
- Regulatory/legal exposure

You run in a STRICT sandbox: no network, no file writes outside /tmp.
Report your findings concisely.`,

  general: (desc, orig, alt) =>
    `[COUNTERFACTUAL EXPLORATION]
Original decision: ${orig}
What if instead: ${alt}
Context: ${desc}

You are a SHADOW agent. The main agent chose one path; you explore the alternative.
Find risks, edge cases, and insights the original decision missed.

You run in a STRICT sandbox: no network, no file writes outside /tmp, project files read-only.
Report your findings concisely.`,
};

/**
 * Build a Counterfactual from tool call + domain + user-provided descriptions.
 */
export function constructCounterfactual(
  domain: ShadowDomain,
  counterfactualDesc: string,
  toolCall: ToolCall,
): Counterfactual {
  const originalSummary = summarizeToolCall(toolCall);
  return {
    description: counterfactualDesc,
    domain,
    originalDecision: originalSummary,
    alternativeScenario: counterfactualDesc,
    context: {
      toolName: toolCall.name,
      toolInput: toolCall.input,
      domain,
    },
  };
}

/**
 * Build counterfactual system prompt for the shadow oracle.
 */
export function buildShadowSystemPrompt(cf: Counterfactual): string {
  const template = COUNTERFACTUAL_TEMPLATES[cf.domain];
  return template(cf.description, cf.originalDecision, cf.alternativeScenario);
}

/** Human-readable summary of a tool call. */
function summarizeToolCall(call: ToolCall): string {
  const inputStr = JSON.stringify(call.input).slice(0, 200);
  return `${call.name}(${inputStr})`;
}

// ---------------------------------------------------------------------------
// Domain classifier (auto-capture heuristic)
// ---------------------------------------------------------------------------

/**
 * Classify whether a tool call is high-stake and warrants auto-shadowing.
 * Heuristic: destructive writes, network calls, security-sensitive paths.
 */
export function classifyToolCallStake(call: ToolCall): { highStake: boolean; domain?: ShadowDomain } {
  const { name, input } = call;

  // Destructive writes → high stake
  if (name === "Edit" || name === "Write" || name === "MultiEdit") {
    const filePath = typeof input.filePath === "string" ? input.filePath : "";
    // Security-sensitive paths
    if (filePath.includes("auth") || filePath.includes("secret") ||
        filePath.includes("token") || filePath.includes("permission") ||
        filePath.includes("config") || filePath.includes(".env")) {
      return { highStake: true, domain: "config" };
    }
    // CI/CD, deployment paths
    if (filePath.includes("Dockerfile") || filePath.includes(".github/workflows") ||
        filePath.includes("deploy") || filePath.includes("k8s") ||
        filePath.includes("terraform")) {
      return { highStake: true, domain: "config" };
    }
    // PR-level code changes
    if (filePath.endsWith(".ts") || filePath.endsWith(".js") ||
        filePath.endsWith(".go") || filePath.endsWith(".rs") ||
        filePath.endsWith(".py")) {
      return { highStake: true, domain: "pr" };
    }
  }

  // Destructive bash commands
  if (name === "Bash") {
    const cmd = typeof input.command === "string" ? input.command : "";
    const lc = cmd.toLowerCase();
    // Version-control ops are "pr" domain — including the dangerous ones (force
    // push, hard reset). They must be classified BEFORE the generic dangerWords
    // check, or "git push" falls into "config" and gets irrelevant
    // counterfactuals ("resource exhaustion under load") instead of VCS ones
    // ("overwrites a teammate's commits").
    if (lc.includes("git push") || lc.includes("git reset --hard") ||
        lc.includes("git merge") || lc.includes("git rebase") ||
        lc.includes("git commit")) {
      return { highStake: true, domain: "pr" };
    }
    const dangerWords = ["DROP", "DELETE FROM", "ALTER TABLE", "truncate",
      "kubectl delete", "terraform destroy",
      "npm publish", "docker push"];
    // rm -rf is dangerous EXCEPT known-benign cache/tmp cleanups — those spawn
    // pure-noise shadows (ledger shows `rm -rf ~/.svelka/cache` six times, all
    // killed with no insight). Skip the whole command if it only cleans caches.
    if (lc.includes("rm -rf")) {
      const rmTargetsCache = /rm -rf\s+(?:~?[\/\w-]*\/)?(?:\.?cache|\.?tmp|node_modules\/\.?cache|\.trash|__pycache__)/.test(lc);
      const hasOtherDanger = dangerWords.some((w) => lc.includes(w));
      if (!rmTargetsCache || hasOtherDanger) {
        return { highStake: true, domain: "config" };
      }
    } else if (dangerWords.some((w) => lc.includes(w))) {
      return { highStake: true, domain: "config" };
    }
    // Network calls: only WRITE requests warrant a shadow. Read-only GETs
    // (health checks, fetching agents list) are the #1 noise source in the
    // ledger — they spawn a shadow that can only echo the response back.
    const writeHttp = ["-x post", "-x put", "-x patch", "-x delete",
      "--data", "--data-raw", "--upload-file", "-f '", "-f \""];
    if ((lc.includes("curl") || lc.includes("wget")) &&
        writeHttp.some((w) => lc.includes(w))) {
      return { highStake: true, domain: "general" };
    }
  }

  return { highStake: false };
}

/**
 * Clean up a shadow's temp directory.
 */
export function cleanupShadowTemp(shadowId: string): void {
  const tempDir = shadowTempDir(shadowId);
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
}
