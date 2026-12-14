#!/usr/bin/env bun

// svelka-proof — Commit Proof Chain CLI
// Usage: bun run scripts/svelka-proof.ts [status|verify|inspect|export|reset]
//   status              chain stats
//   verify              re-hash entire chain, report any break
//   verify --seq N      verify single receipt
//   inspect --seq N     show receipt detail
//   inspect --last N    show last N receipts
//   export              dump chain.jsonl to stdout
//   reset               clear chain (irreversible)

import { execFileSync } from "node:child_process";
import { readAnchor } from "../src/proof-chain/anchor.ts";
import { receiptLabel, verifyChain } from "../src/proof-chain/chain.ts";
import { readChain, readState, resetChain } from "../src/proof-chain/store.ts";

const args = process.argv.slice(2);
const cmd = args[0] ?? "status";

function getFlag(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

function formatDate(ts: number): string {
  return new Date(ts).toISOString().replace("T", " ").slice(0, 19);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function cmdGaps(): void {
  const repo = getFlag("--repo") ?? process.cwd();
  let commits: string[];
  try {
    const raw = git(repo, ["rev-list", "--first-parent", "--reverse", "HEAD"]);
    commits = raw ? raw.split("\n").filter(Boolean) : [];
  } catch (error) {
    console.error(`Git history okunamadı: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const chain = readChain();
  const receiptByCommit = new Map(chain.map((receipt) => [receipt.commitHash, receipt]));
  const missing = commits.filter((commit) => !receiptByCommit.has(commit));
  console.log(`Commits: ${commits.length}`);
  console.log(`Receipts: ${chain.filter((receipt) => receipt.seq > 0).length}`);
  if (missing.length === 0) {
    console.log("✓ Proof gap yok");
    return;
  }
  console.log(`✗ Proof olmayan commit: ${missing.length}`);
  for (const commit of missing) console.log(`  ${commit}`);
  process.exitCode = 1;
}

// ── status ────────────────────────────────────────────────────────────────────

function cmdStatus(): void {
  const state = readState();
  const chain = readChain();
  console.log("Proof Chain Status");
  console.log("──────────────────");
  console.log(`Enabled:     yes`);
  console.log(`Commits:     ${state.totalCommits}`);
  console.log(`Total ops:   ${state.totalOps}`);
  console.log(`Last seq:    ${state.lastSeq >= 0 ? state.lastSeq : "-"}`);
  console.log(
    `Last hash:   ${state.lastSeq >= 0 ? `${state.lastHash.slice(0, 16)}...` : "-"}`,
  );
  console.log(
    `Pending ops: ${state.pendingOps.length}`,
  );
  if (state.pendingOps.length > 0) {
    for (const op of state.pendingOps) {
      console.log(`  ${op.tool} ${op.filePath ?? op.command ?? ""}`);
    }
  }
  console.log(
    `Last receipt:${state.lastSeq >= 0 ? ` #${String(state.lastSeq).padStart(6, "0")}` : " -"}`,
  );
  if (chain.length > 0) {
    const last = chain[chain.length - 1];
    console.log(`  ${receiptLabel(last)}`);
    console.log(`  ${formatDate(last.timestamp)}`);
  }
}

// ── verify ────────────────────────────────────────────────────────────────────

function cmdVerify(): void {
  const seqStr = getFlag("--seq");
  const chain = readChain();

  if (chain.length === 0) {
    console.log("Chain is empty — nothing to verify.");
    process.exit(1);
  }

  if (seqStr) {
    const seq = parseInt(seqStr, 10);
    const r = chain.find((r) => r.seq === seq);
    if (!r) {
      console.log(`Receipt #${String(seq).padStart(6, "0")} not found.`);
      process.exit(1);
    }
    const subset = chain.filter((r) => r.seq <= seq);
    const result = verifyChain(subset);
    if (result.valid) {
      console.log(`✓ #${String(seq).padStart(6, "0")} valid`);
    } else {
      console.log(
        `✗ FAIL at #${String(result.failAt ?? seq).padStart(6, "0")}`,
      );
      if (result.expected && result.got) {
        console.log(`  expected: ${result.expected}`);
        console.log(`  got:      ${result.got}`);
      }
      process.exit(1);
    }
    return;
  }

  const result = verifyChain(chain);
  if (result.valid) {
    console.log(`✓ Chain valid — ${result.total} receipts`);
    if (args.includes("--anchors")) {
      const repo = getFlag("--repo") ?? process.cwd();
      let ok = 0, missing = 0, bad = 0;
      for (const r of chain) {
        if (r.seq === 0) continue; // genesis'in commit'i yok
        const a = readAnchor(r.commitHash, repo);
        if (!a) { missing++; continue; }
        if (a.seq === r.seq && a.proofHash === r.hash) ok++;
        else {
          bad++;
          console.log(`  ✗ anchor mismatch at #${String(r.seq).padStart(6, "0")} (${r.commitHash.slice(0, 7)})`);
        }
      }
      console.log(`  anchors: ${ok} ok, ${missing} missing, ${bad} mismatch (repo: ${repo})`);
      if (bad > 0) process.exit(1);
    }
  } else {
    console.log(
      `✗ Chain broken at #${String(result.failAt ?? 0).padStart(6, "0")}`,
    );
    if (result.expected && result.got) {
      console.log(`  expected: ${result.expected}`);
      console.log(`  got:      ${result.got}`);
    }
    process.exit(1);
  }
}

// ── inspect ───────────────────────────────────────────────────────────────────

function cmdInspect(): void {
  const seqStr = getFlag("--seq");
  const lastStr = getFlag("--last");
  const chain = readChain();

  if (seqStr) {
    const seq = parseInt(seqStr, 10);
    const r = chain.find((r) => r.seq === seq);
    if (!r) {
      console.log(`Receipt #${String(seq).padStart(6, "0")} not found.`);
      process.exit(1);
    }
    printReceipt(r);
    return;
  }

  const last = lastStr ? parseInt(lastStr, 10) : 5;
  const tail = chain.slice(-last);
  for (const r of tail) {
    printReceipt(r);
    console.log("---");
  }
}

function printReceipt(r: import("../src/proof-chain/types.ts").CommitReceipt): void {
  console.log(`#${String(r.seq).padStart(6, "0")}  ${receiptLabel(r)}`);
  console.log(`  commit:     ${r.commitHash}`);
  console.log(`  prev commit:${r.prevCommitHash || "—"}`);
  console.log(`  prev proof: ${r.prevProofHash.slice(0, 16)}...`);
  console.log(`  diff hash:  ${r.diffHash.slice(0, 16)}...`);
  console.log(`  ops hash:   ${r.toolOpsHash.slice(0, 16)}...`);
  if (r.provenance && r.provenance.model) {
    console.log(`  model:      ${r.provenance.model}`);
    if (r.provenance.provider) console.log(`  provider:   ${r.provenance.provider}`);
    console.log(`  prompt:     ${r.provenance.userPromptHash.slice(0, 12)}...`);
  }
  console.log(`  proof hash: ${r.hash.slice(0, 16)}...`);
  console.log(`  nonce:      ${r.nonce.slice(0, 16)}...`);
  console.log(`  session:    ${r.sessionId}`);
  console.log(`  time:       ${formatDate(r.timestamp)}`);
}

// ── export ────────────────────────────────────────────────────────────────────

function cmdExport(): void {
  const chain = readChain();
  for (const r of chain) {
    process.stdout.write(`${JSON.stringify(r)}\n`);
  }
}

// ── reset ─────────────────────────────────────────────────────────────────────

function cmdReset(): void {
  resetChain();
  console.log("Chain reset — all receipts cleared.");
}

// ── dispatch ──────────────────────────────────────────────────────────────────

switch (cmd) {
  case "status":
    cmdStatus();
    break;
  case "verify":
    cmdVerify();
    break;
  case "gaps":
    cmdGaps();
    break;
  case "inspect":
    cmdInspect();
    break;
  case "export":
    cmdExport();
    break;
  case "reset":
    cmdReset();
    break;
  case "-h":
  case "--help":
  default:
    console.log("svelka-proof — Commit Proof Chain CLI");
    console.log("");
    console.log("  status              chain stats");
    console.log("  verify              re-hash entire chain");
    console.log("  verify --anchors [--repo P]  also check git notes anchors");
    console.log("  verify --seq N      verify single receipt");
    console.log("  gaps [--repo P]    list commits without a proof receipt");
    console.log("  inspect --seq N    show receipt detail");
    console.log("  inspect --last N    show last N receipts");
    console.log("  export              dump chain.jsonl");
    console.log("  reset               clear chain (irreversible)");
    break;
}
