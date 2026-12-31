import { execFile } from "node:child_process";
import type { LLMProvider } from "../provider/provider.ts";
import { smallFastModel } from "../provider/index.ts";
import { listSessions, readSession } from "../session/store.ts";
import { adaptiveCursor, compareAndSetAdaptiveCursor, loadAdaptiveCursorSnapshot, setAdaptiveCursor, type AdaptiveCursorSnapshot } from "./adaptive-cursor.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";
import { adaptiveModelFromProvider } from "./provider-adapter.ts";
import { projectLearningCommitProcessed, type ProjectHistoryCommit } from "./project-learning.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { MAX_SESSIONS_PER_BATCH, sessionLearningInputFromMessages, sessionLearningInputProcessed, type SessionLearningInput } from "./session-learning.ts";
import { learnFromSessions } from "./session-runtime.ts";

const MAX_PROJECT_COMMITS = 12;
const MAX_PROJECT_LOG_SCAN = 120;
const MAX_SESSION_DISCOVERY = 100;
const MAX_SESSION_MESSAGES = 200;
const GIT_COMMAND_TIMEOUT_MS = 2_000;
const GIT_COLLECTION_BUDGET_MS = 5_000;
const GIT_MAX_BUFFER = 512 * 1024;
// Commit subjects are untrusted repository content and Git permits extremely
// long first lines. Ask git for two independently bounded render widths: if the
// strings differ the original subject exceeded 160 display columns, so omit the
// metadata entirely instead of forwarding a truncated credential prefix. This
// keeps stdout bounded without weakening project-learning's secret boundary.
const GIT_LOG_FORMAT = "--format=%H%x00%<(160,trunc)%s%x00%<(161,trunc)%s%x00";
const EXTERNAL_SOURCES = new Set(["claude", "codex", "hermes"]);

type DiscoveryCursorSource = "git_history" | "historical_session";
type TimedTaskOutcome = "settled" | "aborted";

export interface ProductionTasteContext {
  provider: LLMProvider;
  model?: string;
  sessionId: string;
  projectId: string;
  cwd: string;
  home?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProductionSessionLearningInputs {
  historical: SessionLearningInput[];
  imported: SessionLearningInput[];
}

export interface ProjectHistoryCursorContext {
  projectId: string;
  home?: string;
  signal?: AbortSignal;
  onDiscoveryCursor?: (cursor: string) => void;
}

interface GitLogEntry { sha: string; subject: string }
interface GitWindowResult { commits: ProjectHistoryCommit[]; examined: number; failed: boolean }

function readDiscoveryCursor(source: DiscoveryCursorSource, identity: string, home?: string): string | undefined {
  try {
    return adaptiveCursor(source, identity, home);
  } catch {
    return undefined;
  }
}

function restoreDiscoveryCursor(
  source: DiscoveryCursorSource,
  identity: string,
  previous: string | undefined,
  advancedByThisWorker: string | undefined,
  home?: string,
): void {
  if (advancedByThisWorker === undefined) return;
  try {
    compareAndSetAdaptiveCursor(source, identity, advancedByThisWorker, previous ?? "", home);
  } catch {
    // Best effort only; item checkpoints remain authoritative.
  }
}

function learnerResultFailed(result: unknown): boolean {
  if (result === undefined) return true;
  if (!result || typeof result !== "object") return false;
  const error = (result as { error?: unknown }).error;
  return typeof error === "string" && error.length > 0;
}

function gitOutputOverflow(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    || (error instanceof Error && /maxBuffer|stdout maxBuffer/i.test(error.message));
}

function gitOutput(
  cwd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  maxBuffer = GIT_MAX_BUFFER,
  overflowValue?: string,
): Promise<string | null> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: Math.max(1, Math.min(GIT_COMMAND_TIMEOUT_MS, timeoutMs)),
        maxBuffer,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) => {
        if (error) {
          resolve(overflowValue !== undefined && gitOutputOverflow(error) ? overflowValue : null);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : null);
      },
    );
  });
}

function parseGitLog(log: string): GitLogEntry[] {
  const fields = log.split("\0");
  const entries: GitLogEntry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const sha = fields[index]!.trim();
    const shortSubject = fields[index + 1]!.trim();
    const widerSubject = fields[index + 2]!.trim();
    // Equal bounded renders mean the complete subject fit inside 160 columns.
    // A difference proves truncation; never pass that partial metadata onward.
    const subject = shortSubject === widerSubject ? shortSubject : "[oversized subject omitted]";
    if (/^[0-9a-f]{40,64}$/i.test(sha)) entries.push({ sha, subject });
  }
  return entries;
}

async function collectGitWindow(
  cwd: string,
  entries: GitLogEntry[],
  limit: number,
  cursorContext: ProjectHistoryCursorContext | undefined,
  remaining: () => number,
  cursorSnapshot?: AdaptiveCursorSnapshot,
): Promise<GitWindowResult> {
  const commits: ProjectHistoryCommit[] = [];
  let examined = 0;
  for (const entry of entries) {
    if (commits.length >= limit) break;
    if (remaining() <= 0 || cursorContext?.signal?.aborted) return { commits: [], examined, failed: true };
    examined += 1;
    if (cursorContext && projectLearningCommitProcessed(cursorContext.projectId, entry.sha, cursorContext.home, cursorSnapshot)) continue;

    const names = await gitOutput(
      cwd,
      ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", entry.sha, "--"],
      remaining(),
      cursorContext?.signal,
      GIT_MAX_BUFFER,
      "",
    );
    if (names === null) return { commits: [], examined, failed: true };
    const files = names.split("\n").map((value) => value.trim()).filter(Boolean);
    if (!files.length) continue;
    const diff = await gitOutput(
      cwd,
      ["show", "--format=", "--no-ext-diff", "--no-renames", "--unified=3", entry.sha, "--"],
      remaining(),
      cursorContext?.signal,
      GIT_MAX_BUFFER,
      "",
    );
    if (diff === null) return { commits: [], examined, failed: true };
    commits.push({ sha: entry.sha, subject: entry.subject, files, diff });
  }
  return { commits, examined, failed: false };
}

function gitBacklogOffset(projectId: string, scanLimit: number, home?: string, cursorSnapshot?: AdaptiveCursorSnapshot): number {
  let raw: string | undefined;
  if (cursorSnapshot) {
    raw = cursorSnapshot.cursor("git_history", `git-discovery:${projectId}`);
  } else {
    raw = readDiscoveryCursor("git_history", `git-discovery:${projectId}`, home);
  }
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? Math.max(scanLimit, parsed) : scanLimit;
}

function setGitBacklogOffset(
  projectId: string,
  offset: number,
  home?: string,
  onDiscoveryCursor?: (cursor: string) => void,
): void {
  try {
    const cursor = String(Math.max(0, Math.floor(offset)));
    setAdaptiveCursor("git_history", `git-discovery:${projectId}`, cursor, home);
    onDiscoveryCursor?.(cursor);
  } catch {
    // Best-effort discovery progress only.
  }
}

export async function collectProjectHistory(
  cwd: string,
  maxCommits = MAX_PROJECT_COMMITS,
  cursorContext?: ProjectHistoryCursorContext,
): Promise<ProjectHistoryCommit[]> {
  if (cursorContext?.signal?.aborted) return [];
  const requested = Number.isFinite(maxCommits) ? Math.floor(maxCommits) : MAX_PROJECT_COMMITS;
  const limit = Math.max(1, Math.min(MAX_PROJECT_COMMITS, requested));
  const scanLimit = cursorContext
    ? Math.min(MAX_PROJECT_LOG_SCAN, Math.max(limit, limit * 10))
    : limit;
  const deadline = Date.now() + GIT_COLLECTION_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  const log = await gitOutput(
    cwd,
    ["log", "--no-merges", `-n${scanLimit}`, GIT_LOG_FORMAT],
    remaining(),
    cursorContext?.signal,
  );
  if (!log) return [];

  const recentEntries = parseGitLog(log);
  const cursorSnapshot = cursorContext && recentEntries.length > 0
    ? loadAdaptiveCursorSnapshot(cursorContext.home)
    : undefined;
  const reserveBacklogSlot = Boolean(cursorContext && limit > 1 && recentEntries.length >= scanLimit);
  const recentLimit = reserveBacklogSlot ? limit - 1 : limit;
  const recent = await collectGitWindow(cwd, recentEntries, recentLimit, cursorContext, remaining, cursorSnapshot);
  if (recent.failed || !cursorContext || recentEntries.length < scanLimit) return recent.commits;
  if (!reserveBacklogSlot && recent.commits.length >= limit) return recent.commits;

  const refillRecent = async (base: ProjectHistoryCommit[]): Promise<ProjectHistoryCommit[]> => {
    if (base.length >= limit || recent.examined >= recentEntries.length) return base;
    const refill = await collectGitWindow(
      cwd,
      recentEntries.slice(recent.examined),
      limit - base.length,
      cursorContext,
      remaining,
      cursorSnapshot,
    );
    return refill.failed ? base : [...base, ...refill.commits];
  };

  const backlogOffset = gitBacklogOffset(cursorContext.projectId, scanLimit, cursorContext.home, cursorSnapshot);
  const backlogLog = await gitOutput(
    cwd,
    ["log", "--no-merges", `--skip=${backlogOffset}`, `-n${scanLimit}`, GIT_LOG_FORMAT],
    remaining(),
    cursorContext.signal,
  );
  if (backlogLog === null) return recent.commits;
  const backlogEntries = parseGitLog(backlogLog);
  if (!backlogEntries.length) {
    setGitBacklogOffset(cursorContext.projectId, scanLimit, cursorContext.home, cursorContext.onDiscoveryCursor);
    return refillRecent(recent.commits);
  }

  const backlog = await collectGitWindow(cwd, backlogEntries, limit - recent.commits.length, cursorContext, remaining, cursorSnapshot);
  if (backlog.failed) return recent.commits;
  const reachedPageEnd = backlog.examined >= backlogEntries.length;
  const reachedHistoryEnd = backlogEntries.length < scanLimit && reachedPageEnd;
  setGitBacklogOffset(
    cursorContext.projectId,
    reachedHistoryEnd ? scanLimit : backlogOffset + backlog.examined,
    cursorContext.home,
    cursorContext.onDiscoveryCursor,
  );
  return refillRecent([...recent.commits, ...backlog.commits]);
}

interface ImportedMessageGroup {
  source: string;
  externalId: string;
  messages: ReturnType<typeof readSession>;
}

function partitionSessionMessages(messages: ReturnType<typeof readSession>): {
  imported: ImportedMessageGroup[];
  historical: ReturnType<typeof readSession>;
} {
  const groups = new Map<string, ImportedMessageGroup>();
  const historical: ReturnType<typeof readSession> = [];

  for (const message of messages) {
    const source = message.metadata?.importedFrom;
    const externalId = message.metadata?.externalSessionId;
    if (typeof source === "string" && EXTERNAL_SOURCES.has(source) && typeof externalId === "string" && externalId.trim()) {
      const normalizedId = externalId.trim();
      const key = `${source}\0${normalizedId}`;
      let group = groups.get(key);
      if (!group) {
        group = { source, externalId: normalizedId, messages: [] };
        groups.set(key, group);
      }
      group.messages.push(message);
      continue;
    }
    if (source === undefined && externalId === undefined) historical.push(message);
  }

  return { imported: [...groups.values()], historical };
}

function rotatingSessionWindow<T extends { id: string }>(entries: T[], cursor: string | undefined): T[] {
  if (entries.length <= MAX_SESSION_DISCOVERY) return entries;
  const cursorIndex = cursor ? entries.findIndex((entry) => entry.id === cursor) : -1;
  const start = cursorIndex >= 0 ? (cursorIndex + 1) % entries.length : 0;
  const window: T[] = [];
  for (let offset = 0; offset < MAX_SESSION_DISCOVERY; offset += 1) {
    window.push(entries[(start + offset) % entries.length]!);
  }
  return window;
}

export function collectSessionLearningInputs(
  cwd: string,
  currentSessionId: string,
  projectId: string,
  home?: string,
  signal?: AbortSignal,
  onDiscoveryCursor?: (cursor: string) => void,
): ProductionSessionLearningInputs {
  const result: ProductionSessionLearningInputs = { historical: [], imported: [] };
  if (signal?.aborted) return result;
  const historicalIdentity = `historical:${projectId}`;
  const importedIdentity = `imported:${projectId}`;
  const discoveryIdentity = `session-discovery:${projectId}`;
  let entries;
  try {
    entries = listSessions(cwd, home, {
      includeArchived: true,
      includeFirstUserLine: false,
    });
  } catch {
    return result;
  }

  let discoveryCursor: string | undefined;
  try {
    const cursorSnapshot = loadAdaptiveCursorSnapshot(home);
    discoveryCursor = cursorSnapshot.cursor("historical_session", discoveryIdentity);
  } catch {
    discoveryCursor = undefined;
  }
  const window = rotatingSessionWindow(entries, discoveryCursor);
  let lastScannedId: string | undefined;
  for (const entry of window) {
    if (signal?.aborted) break;
    if (result.historical.length >= MAX_SESSIONS_PER_BATCH && result.imported.length >= MAX_SESSIONS_PER_BATCH) break;
    lastScannedId = entry.id;
    let messages: ReturnType<typeof readSession>;
    try {
      messages = readSession(entry.id, cwd, home, MAX_SESSION_MESSAGES);
    } catch {
      continue;
    }

    const partition = partitionSessionMessages(messages);
    if (result.imported.length < MAX_SESSIONS_PER_BATCH) {
      for (const imported of partition.imported) {
        if (result.imported.length >= MAX_SESSIONS_PER_BATCH) break;
        const input = sessionLearningInputFromMessages(
          `${imported.source}:${imported.externalId}`,
          "imported_session",
          imported.messages,
          projectId,
        );
        if (input && !sessionLearningInputProcessed(importedIdentity, input, home)) result.imported.push(input);
      }
    }

    if (entry.id === currentSessionId || result.historical.length >= MAX_SESSIONS_PER_BATCH) continue;
    const historicalInput = sessionLearningInputFromMessages(
      entry.id,
      "historical_session",
      partition.historical,
      projectId,
    );
    if (historicalInput && !sessionLearningInputProcessed(historicalIdentity, historicalInput, home)) {
      result.historical.push(historicalInput);
    }
  }

  if (lastScannedId && entries.length > MAX_SESSION_DISCOVERY && !signal?.aborted) {
    try {
      setAdaptiveCursor("historical_session", discoveryIdentity, lastScannedId, home);
      onDiscoveryCursor?.(lastScannedId);
    } catch {
      // Best-effort discovery progress only.
    }
  }
  return result;
}

async function runWithTimeout(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  task: (signal: AbortSignal) => Promise<unknown>,
): Promise<TimedTaskOutcome> {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  if (controller.signal.aborted) {
    parentSignal?.removeEventListener("abort", abortFromParent);
    return "aborted";
  }
  const timeout = Math.max(250, Math.min(30_000, timeoutMs ?? 5_000));
  const timer = setTimeout(() => controller.abort(new Error("adaptive context learner timeout")), timeout);
  const aborted = new Promise<TimedTaskOutcome>((resolve) => {
    if (controller.signal.aborted) resolve("aborted");
    else controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const settledTask = task(controller.signal).then<TimedTaskOutcome, TimedTaskOutcome>(() => "settled", () => "settled");
  try {
    return await Promise.race([settledTask, aborted]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}

export async function learnProductionTasteContext(input: ProductionTasteContext): Promise<void> {
  if (!adaptiveLearningEnabled(input.home) || input.signal?.aborted || !input.cwd.trim() || !input.projectId.trim()) return;
  const mainModel = input.model ?? input.provider.model;
  const model = adaptiveModelFromProvider(input.provider, smallFastModel(mainModel));

  const gitDiscoveryIdentity = `git-discovery:${input.projectId}`;
  const gitDiscoveryBefore = readDiscoveryCursor("git_history", gitDiscoveryIdentity, input.home);
  let gitDiscoveryAdvanced: string | undefined;
  try {
    const commits = await collectProjectHistory(input.cwd, MAX_PROJECT_COMMITS, {
      projectId: input.projectId,
      ...(input.home !== undefined ? { home: input.home } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      onDiscoveryCursor: (cursor) => { gitDiscoveryAdvanced = cursor; },
    });
    if (commits.length) {
      let result: Awaited<ReturnType<typeof learnFromProjectHistory>> | undefined;
      const outcome = await runWithTimeout(input.signal, input.timeoutMs, async (signal) => {
        result = await learnFromProjectHistory(
          { home: input.home, model, timeoutMs: input.timeoutMs },
          { projectId: input.projectId, sessionId: input.sessionId, commits, signal },
        );
      });
      if (outcome === "aborted" || learnerResultFailed(result)) {
        restoreDiscoveryCursor("git_history", gitDiscoveryIdentity, gitDiscoveryBefore, gitDiscoveryAdvanced, input.home);
      }
    }
  } catch {
    restoreDiscoveryCursor("git_history", gitDiscoveryIdentity, gitDiscoveryBefore, gitDiscoveryAdvanced, input.home);
  }

  if (input.signal?.aborted) return;
  const sessionDiscoveryIdentity = `session-discovery:${input.projectId}`;
  const sessionDiscoveryBefore = readDiscoveryCursor("historical_session", sessionDiscoveryIdentity, input.home);
  let sessionDiscoveryAdvanced: string | undefined;
  let sessions: ProductionSessionLearningInputs = { historical: [], imported: [] };
  try {
    sessions = collectSessionLearningInputs(
      input.cwd,
      input.sessionId,
      input.projectId,
      input.home,
      input.signal,
      (cursor) => { sessionDiscoveryAdvanced = cursor; },
    );
  } catch {
    // Isolate session-store discovery failures.
  }

  let sessionLearningFailed = false;
  if (sessions.historical.length) {
    let result: Awaited<ReturnType<typeof learnFromSessions>> | undefined;
    const outcome = await runWithTimeout(input.signal, input.timeoutMs, async (signal) => {
      result = await learnFromSessions(
        { home: input.home, model, timeoutMs: input.timeoutMs },
        {
          identity: `historical:${input.projectId}`,
          sessionId: input.sessionId,
          projectId: input.projectId,
          sessions: sessions.historical,
          signal,
        },
      );
    });
    sessionLearningFailed ||= outcome === "aborted" || learnerResultFailed(result);
  }
  if (sessions.imported.length) {
    let result: Awaited<ReturnType<typeof learnFromSessions>> | undefined;
    const outcome = await runWithTimeout(input.signal, input.timeoutMs, async (signal) => {
      result = await learnFromSessions(
        { home: input.home, model, timeoutMs: input.timeoutMs },
        {
          identity: `imported:${input.projectId}`,
          sessionId: input.sessionId,
          projectId: input.projectId,
          sessions: sessions.imported,
          signal,
        },
      );
    });
    sessionLearningFailed ||= outcome === "aborted" || learnerResultFailed(result);
  }
  if (sessionLearningFailed) {
    restoreDiscoveryCursor("historical_session", sessionDiscoveryIdentity, sessionDiscoveryBefore, sessionDiscoveryAdvanced, input.home);
  }
}
