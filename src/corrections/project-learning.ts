import { createHash } from "node:crypto";
import { adaptiveCursorProcessed, loadAdaptiveCursorSnapshot, setAdaptiveCursors, type AdaptiveCursorSnapshot } from "./adaptive-cursor.ts";
import { adaptiveTextContainsSecret, sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

export interface ProjectHistoryCommit { sha: string; subject: string; files: string[]; diff: string }
interface ProjectLearningCheckpoint { identity: string; cursor: string }
export interface ProjectLearningBatch {
  cursor: string;
  text: string;
  commitCount: number;
  checkpoints: ProjectLearningCheckpoint[];
}
export interface ProjectLearningOptions { maxCommits?: number; maxFilesPerCommit?: number; maxDiffChars?: number; home?: string; cursorSnapshot?: AdaptiveCursorSnapshot }
const NOISY_FILE = /(?:^|\/)(?:dist|build|coverage|vendor|node_modules|generated|\.next|out|target)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.ya?ml|npm-shrinkwrap\.json|composer\.lock|poetry\.lock|Cargo\.lock)$|(?:\.generated|\.gen)\.[cm]?[jt]sx?$|\.(?:lock|min\.(?:js|css|mjs|cjs)|map|png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|tgz|woff2?|ttf|wasm|bin|exe|dll|dylib|so|class|jar|sqlite3?|db|parquet|mp[34]|mov|wav)$/i;
// File names and directory namespaces that conventionally contain credentials or
// private state are not useful taste evidence. Exclude the whole hunk, not just
// recognizable secret shapes inside it: unknown/custom credentials must never be
// sent to a learner, including generic "value" fields in Terraform state.
const PRIVATE_FILE = /(?:^|\/)(?:\.?secrets?|\.?credentials?)(?:\/|$)|(?:^|\/)(?:\.env(?:\.[^/]*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|application[_-]default[_-]credentials\.json|service[_-]account[^/]*\.json|kubeconfig|[^/]+(?:\.auto)?\.tfvars(?:\.json)?|[^/]+\.tfstate(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx))$|(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/i;
const MERGE_SUBJECT = /^merge\b/i;
const MAX_TEXT_PER_COMMIT = 6_000;
const MIN_DIFF_SAMPLE = 512;
const BATCH_SEPARATOR = "\n\n---\n\n";
function learnableFile(file: string): boolean { return !NOISY_FILE.test(file) && !PRIVATE_FILE.test(file); }
function secretBearing(value: string): boolean { return adaptiveTextContainsSecret(value); }
function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
function diffHeaderFiles(line: string): { before: string; after: string } | undefined {
  const prefix = "diff --git a/";
  if (!line.startsWith(prefix)) return undefined;
  // Use the final ` b/` separator so path substrings cannot make a filtered
  // sibling hunk (e.g. src/config.ts.map) match src/config.ts by prefix.
  const split = line.lastIndexOf(" b/");
  if (split <= prefix.length) return undefined;
  return { before: line.slice(prefix.length, split), after: line.slice(split + 3) };
}
function sanitizeDiff(diff: string, files: string[]): string {
  // Sanitize the complete diff first so multiline credentials such as PEM
  // private-key blocks are matched as a unit and generic assignments are dropped.
  const sanitized = sanitizeAdaptiveLearnerText(diff);
  const lines = sanitized.split("\n");
  const hasFileHeaders = lines.some((line) => line.startsWith("diff --git "));
  if (!hasFileHeaders) return sanitized;

  // `git show` contains every file in a mixed commit. Keep only exact sections
  // for the already-filtered learnable file list. Unknown/quoted header shapes
  // fail closed instead of leaking a hunk we could not attribute safely.
  const allowed = new Set(files);
  let keep = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const header = diffHeaderFiles(line);
      keep = Boolean(header && header.before === header.after && allowed.has(header.before));
    }
    if (keep) kept.push(line);
  }
  return kept.join("\n");
}
function sanitizeSubject(subject: string): string {
  // Inspect the complete metadata before truncation. Otherwise a provider-shaped
  // secret that crosses the 160-char display boundary can be shortened below the
  // detector's minimum length and leak a credential prefix to the learner.
  return secretBearing(subject) ? "[secret-bearing subject omitted]" : subject.slice(0, 160);
}
function sanitizeFile(file: string): string {
  return secretBearing(file) ? "[secret-bearing file omitted]" : file.slice(0, 160);
}
function checkpointIdentity(projectId: string, sha: string): string { return `${projectId}\0git_history\0${sha}`; }
function checkpointCursor(sha: string): string { return createHash("sha256").update(`project-learning-v2\0${sha}`).digest("hex"); }
export function projectLearningCommitProcessed(projectId: string, sha: string, home?: string, cursorSnapshot?: AdaptiveCursorSnapshot): boolean {
  if (cursorSnapshot) return cursorSnapshot.processed("git_history", checkpointIdentity(projectId, sha), checkpointCursor(sha));
  return adaptiveCursorProcessed("git_history", checkpointIdentity(projectId, sha), checkpointCursor(sha), home);
}

export function buildProjectLearningBatch(projectId: string, commits: ProjectHistoryCommit[], options: ProjectLearningOptions = {}): ProjectLearningBatch | null {
  const maxCommits = boundedInt(options.maxCommits, 12, 1, 50);
  const maxFiles = boundedInt(options.maxFilesPerCommit, 12, 1, 40);
  const maxChars = boundedInt(options.maxDiffChars, 24_000, 1_000, 100_000);
  const eligible = commits.filter((commit) => !MERGE_SUBJECT.test(commit.subject) && commit.files.some(learnableFile));
  if (!eligible.length) return null;

  const cursorSnapshot = options.cursorSnapshot ?? loadAdaptiveCursorSnapshot(options.home);
  let remaining = maxChars;
  let unprocessedSeen = 0;
  const blocks: string[] = [];
  const checkpoints: ProjectLearningCheckpoint[] = [];
  for (const commit of eligible) {
    const rawFiles = commit.files.filter(learnableFile).slice(0, maxFiles);
    if (!rawFiles.length) continue;
    const identity = checkpointIdentity(projectId, commit.sha);
    const itemCursor = checkpointCursor(commit.sha);
    if (cursorSnapshot.processed("git_history", identity, itemCursor)) continue;

    // maxCommits is a BATCH cap, not an input-window cap. Already checkpointed
    // commits must not consume it or a backlog after the first N rows can starve
    // forever on every replay.
    if (unprocessedSeen >= maxCommits) break;
    unprocessedSeen += 1;

    const separatorCost = blocks.length ? BATCH_SEPARATOR.length : 0;
    const files = rawFiles.map(sanitizeFile);
    const header = `commit ${commit.sha.slice(0, 12)} ${sanitizeSubject(commit.subject)}\nfiles: ${files.join(", ")}\n`;
    const available = Math.min(MAX_TEXT_PER_COMMIT, remaining - separatorCost);
    if (available <= header.length) break;
    const sanitizedDiff = sanitizeDiff(commit.diff, rawFiles);
    const minimumUseful = header.length + Math.min(MIN_DIFF_SAMPLE, sanitizedDiff.length);
    if (available < minimumUseful) break;
    const diff = sanitizedDiff.slice(0, available - header.length);
    const block = `${header}${diff}`;
    blocks.push(block);
    checkpoints.push({ identity, cursor: itemCursor });
    remaining -= separatorCost + block.length;
    if (remaining <= 0) break;
  }
  if (!blocks.length) return null;

  const cursor = createHash("sha256")
    .update(checkpoints.map((checkpoint) => `${checkpoint.identity}:${checkpoint.cursor}`).join("\0"))
    .digest("hex");
  return { cursor, text: blocks.join(BATCH_SEPARATOR), commitCount: blocks.length, checkpoints };
}

export function markProjectLearningBatch(projectId: string, batch: ProjectLearningBatch, home?: string): void {
  setAdaptiveCursors([
    ...batch.checkpoints.map((checkpoint) => ({ source: "git_history" as const, identity: checkpoint.identity, cursor: checkpoint.cursor })),
    { source: "git_history", identity: projectId, cursor: batch.cursor },
  ], home);
}
