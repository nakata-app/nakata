#!/usr/bin/env bun
/**
 * Offline Enterprise Security evidence runner.
 * Runs the real Nakata security suites against their isolated local fixtures.
 * It never contacts customer tenants or external identity/security providers.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const startedAt = new Date().toISOString();
const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
const branch = Bun.spawnSync(["git", "branch", "--show-current"], { cwd: root, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
const runId = `${startedAt.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
const outputDir = join(root, "artifacts", "enterprise-test-lab", runId);
mkdirSync(outputDir, { recursive: true, mode: 0o700 });
chmodSync(dirname(outputDir), 0o700);
const suites = [
  "src/security/enterprise-policy.test.ts",
  "src/security/enterprise-integrations.test.ts",
  "src/security/enterprise-scim-service.test.ts",
  "src/security/enterprise-siem-outbox.test.ts",
  "src/security/enterprise-activation.test.ts",
  "src/plugins/loader.test.ts",
  "src/commands/builtin/enterprise.test.ts",
];
const junitPath = join(outputDir, "junit.xml");
const command = ["bun", "test", ...suites, "--reporter=junit", `--reporter-outfile=${junitPath}`];
const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 180_000 });
const stdout = result.stdout.toString();
const stderr = result.stderr.toString();
writeFileSync(join(outputDir, "test-output.log"), stdout + (stderr ? `\n--- STDERR ---\n${stderr}` : ""), { mode: 0o600 });

let tests = 0, failures = 0, skipped = 0, errors = 0;
let junitAvailable = false;
try {
  const xml = readFileSync(junitPath, "utf8");
  junitAvailable = true;
  const attrs = xml.match(/<testsuites\b([^>]*)>/i)?.[1] ?? xml.match(/<testsuite\b([^>]*)>/i)?.[1] ?? "";
  const attr = (name: string) => Number(attrs.match(new RegExp(`\\b${name}="(\\d+)"`))?.[1] ?? 0);
  tests = attr("tests");
  failures = attr("failures");
  errors = attr("errors");
  skipped = attr("skipped");
} catch { /* preserve a failed run even if the reporter did not emit XML */ }

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const gitStatus = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=no"], { cwd: root, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
const evidence = {
  schema: "nakata.enterprise-test-lab.evidence.v1",
  runId,
  startedAt,
  completedAt: new Date().toISOString(),
  result: result.exitCode === 0 && junitAvailable && failures === 0 && errors === 0 ? "PASS" : "FAIL",
  scope: "offline-local-fixtures-only",
  externalTenantRequired: false,
  externalNetworkRequired: false,
  branch,
  commit,
  trackedWorktreeCleanAtRunEnd: gitStatus.length === 0,
  runtime: { bun: Bun.version, platform: process.platform, arch: process.arch },
  command,
  suites,
  totals: { tests, failures, errors, skipped, exitCode: result.exitCode },
  limitations: [
    "OIDC discovery/JWKS, Microsoft Entra token issuance, Intune/Defender API response handling, and Splunk HEC protocol are exercised over local loopback HTTP fixtures; this is not live vendor certification.",
    "The loopback proxy test verifies Bun fetch routing and NO_PROXY removal; it does not certify arbitrary child processes, TLS inspection, host firewall, IPv6, QUIC, or routed production proxy policy.",
    "Persistent activation is an OS-user-wide opt-in preference across projects and profiles; company-mandated enablement must be enforced by the MDM-managed NAKATA_ENTERPRISE_SECURITY_REQUIRED=1 launch environment.",
    "A passing offline run does not certify compatibility with a live Keycloak/Entra tenant, production MDM/EDR, or a production Splunk instance.",
    "The SCIM suite exercises the real local SCIM HTTP handler and private store; public TLS termination remains an operator deployment responsibility."
  ],
  artifacts: {
    junit: { file: "junit.xml", sha256: junitAvailable ? sha256(junitPath) : null },
    log: { file: "test-output.log", sha256: sha256(join(outputDir, "test-output.log")) }
  }
};
writeFileSync(join(outputDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
writeFileSync(join(outputDir, "SHA256SUMS"), `${[
  `${sha256(join(outputDir, "evidence.json"))}  evidence.json`,
  evidence.artifacts.junit.sha256 ? `${evidence.artifacts.junit.sha256}  junit.xml` : null,
  `${evidence.artifacts.log.sha256}  test-output.log`
].filter(Boolean).join("\n")}\n`, { mode: 0o600 });
console.log(JSON.stringify({ ...evidence, evidenceDirectory: outputDir }, null, 2));
if (evidence.result !== "PASS") process.exit(1);
