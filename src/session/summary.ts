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

function recapPath(sessionJsonlPath: string): string | undefined {
  return sessionJsonlPath.endsWith(".jsonl")
    ? `${sessionJsonlPath.slice(0, -".jsonl".length)}.recap.json`
    : undefined;
}

function safeExistingSummary(path: string): boolean {
  if (!existsSync(path)) return false;
  return !lstatSync(path).isSymbolicLink() && statSync(path).isFile();
}

function readJsonTextField(path: string | undefined, key: "summary" | "recap"): string {
  if (!path) return "";
  try {
    if (!safeExistingSummary(path)) return "";
    if (statSync(path).size > MAX_PREVIOUS_SUMMARY_BYTES) return "";
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_PREVIOUS_SUMMARY_BYTES) return "";
    const o = JSON.parse(raw) as Record<string, unknown>;
    const val = o[key];
    if (typeof val !== "string") return "";
    return Buffer.byteLength(val, "utf8") <= MAX_PREVIOUS_SUMMARY_BYTES ? val : "";
  } catch {
    return "";
  }
}

function writeJsonTextField(
  path: string | undefined,
  key: "summary" | "recap",
  value: string,
): void {
  if (!path || Buffer.byteLength(value, "utf8") > MAX_PREVIOUS_SUMMARY_BYTES) return;
  try {
    // Refuse an attacker-controlled symlink and replace only after a complete
    // private temp file has been flushed in the same directory.
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) return;
    atomicWriteFile(path, JSON.stringify({ [key]: value }));
  } catch {
    /* best-effort; summary persistence is non-critical */
  }
}

export function loadPreviousSummary(sessionJsonlPath: string): string {
  return readJsonTextField(summaryPath(sessionJsonlPath), "summary");
}

export function savePreviousSummary(
  sessionJsonlPath: string,
  summary: string,
): void {
  writeJsonTextField(summaryPath(sessionJsonlPath), "summary", summary);
}

/** Load the latest detailed `/recap` saved alongside `<id>.jsonl`, or `""`. */
export function loadSavedRecap(sessionJsonlPath: string): string {
  return readJsonTextField(recapPath(sessionJsonlPath), "recap");
}

/** Persist the latest `/recap` summary alongside `<id>.jsonl` without altering compaction anchors. */
export function saveSavedRecap(
  sessionJsonlPath: string,
  recap: string,
): void {
  writeJsonTextField(recapPath(sessionJsonlPath), "recap", recap);
}
