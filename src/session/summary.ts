// Per-session previous summary, stored alongside the transcript as <id>.summary.json.
// Used by anchored compaction to preserve context across compactions.

import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { atomicWriteFile } from "../utils/atomic-write.ts";

const MAX_PREVIOUS_SUMMARY_BYTES = 512 * 1024;

function summaryPath(sessionJsonlPath: string): string | undefined {
  return sessionJsonlPath.endsWith(".jsonl")
    ? `${sessionJsonlPath.slice(0, -".jsonl".length)}.summary.json`
    : undefined;
}

function safeExistingSummary(path: string): boolean {
  if (!existsSync(path)) return false;
  return !lstatSync(path).isSymbolicLink() && statSync(path).isFile();
}

export function loadPreviousSummary(sessionJsonlPath: string): string {
  const path = summaryPath(sessionJsonlPath);
  if (!path) return "";
  try {
    if (!safeExistingSummary(path)) return "";
    if (statSync(path).size > MAX_PREVIOUS_SUMMARY_BYTES) return "";
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_PREVIOUS_SUMMARY_BYTES) return "";
    const o = JSON.parse(raw) as { summary?: unknown };
    if (typeof o.summary !== "string") return "";
    return Buffer.byteLength(o.summary, "utf8") <= MAX_PREVIOUS_SUMMARY_BYTES
      ? o.summary
      : "";
  } catch {
    return "";
  }
}

export function savePreviousSummary(
  sessionJsonlPath: string,
  summary: string,
): void {
  const path = summaryPath(sessionJsonlPath);
  if (!path || Buffer.byteLength(summary, "utf8") > MAX_PREVIOUS_SUMMARY_BYTES) return;
  try {
    // Refuse an attacker-controlled symlink and replace only after a complete
    // private temp file has been flushed in the same directory.
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) return;
    atomicWriteFile(path, JSON.stringify({ summary }));
  } catch {
    /* best-effort; summary persistence is non-critical */
  }
}
