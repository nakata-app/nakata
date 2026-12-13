// Darwin rules — prompt injection sidecar.
// Only approved or pinned rules in the canonical private state store enter prompts.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { sanitizeEphemeralLeakage } from "../memory/mnemonics-writeback.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

const DARWIN_RULES_LABEL = "darwin rules";
const MAX_DARWIN_RULES_BYTES = 256 * 1024;

export interface DarwinRule {
  id: string;
  text: string;
  evidence: { n: number; hotfixRate: number; medianTTFF: number | null };
  state: "candidate" | "approved" | "archived";
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

function darwinRulesPath(home: string): string {
  return join(resolveNakataStateDir(home), "darwin", "rules.json");
}

function readRules(home: string): unknown[] {
  const path = darwinRulesPath(home);
  assertNoSymlinkAncestors(path, DARWIN_RULES_LABEL);
  const initial = lstatSync(path, { throwIfNoEntry: false });
  if (!initial) return [];
  if (!initial.isFile() || initial.size > MAX_DARWIN_RULES_BYTES) {
    throw new Error(`${DARWIN_RULES_LABEL} must be a bounded regular file: ${path}`);
  }
  let fd: number | undefined;
  let raw: string;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DARWIN_RULES_BYTES || stat.dev !== initial.dev || stat.ino !== initial.ino) {
      throw new Error("Darwin rules file changed or is not a bounded regular file.");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(8192);
    while (true) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, MAX_DARWIN_RULES_BYTES + 1 - total), null);
      if (!count) break;
      total += count;
      if (total > MAX_DARWIN_RULES_BYTES) throw new Error("Darwin rules exceed size limit.");
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const after = fstatSync(fd);
    if (!after.isFile() || after.size > MAX_DARWIN_RULES_BYTES || after.dev !== stat.dev || after.ino !== stat.ino) {
      throw new Error("Darwin rules changed during read.");
    }
    assertNoSymlinkAncestors(path, DARWIN_RULES_LABEL);
    raw = Buffer.concat(chunks).toString("utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${DARWIN_RULES_LABEL} are corrupt: ${path}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { rules?: unknown }).rules)) {
    throw new Error(`${DARWIN_RULES_LABEL} expected a rules array: ${path}`);
  }
  return (parsed as { rules: unknown[] }).rules;
}

/** Advisory injection: reject unsafe stores, skip malformed entries, redact and dedup. */
export function darwinRulesForInjection(home: string = runtimeHome()): string[] {
  try {
    const ranked: Array<{ text: string; pinned: boolean; score: number; index: number; hasEvidence: boolean }> = [];
    for (const [index, entry] of readRules(home).entries()) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rule = entry as Record<string, unknown>;
      if (typeof rule.text !== "string" || (rule.state !== "approved" && rule.pinned !== true)) continue;

      const text = sanitizeEphemeralLeakage(redactSecrets(rule.text).text).trim();
      if (!text) continue;
      const evidence = rule.evidence && typeof rule.evidence === "object" && !Array.isArray(rule.evidence)
        ? rule.evidence as Record<string, unknown> : undefined;
      const score = (Number(evidence?.n) || 0) * (Number(evidence?.hotfixRate) || 0);
      ranked.push({ text, pinned: rule.pinned === true, score, index, hasEvidence: evidence !== undefined });
    }

    // Evidence-backed stores rank pinned first, then empirical score.
    // Legacy all-evidence-less stores retain historical insertion order.
    if (ranked.some((rule) => rule.hasEvidence)) {
      ranked.sort((a, b) =>
        Number(b.pinned) - Number(a.pinned) || b.score - a.score || a.index - b.index);
    }

    const result: string[] = [];
    const seen = new Set<string>();
    for (const rule of ranked) {
      const key = rule.text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/g, "").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(rule.text);
    }
    return result;
  } catch {
    // Never inject partial or untrusted guidance after a store safety failure.
    return [];
  }
}