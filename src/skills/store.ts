import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import {
  createIndexedRecordCache,
  primeJsonRecordsIndexed,
  readJsonRecordsIndexed,
  statStamp,
} from "../harness/record-cache.ts";
import { join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { redactSecrets } from "../agent/secret-guard.ts";

export interface SkillProvenance {
  episodeId: string;
  outcome: "VERIFIED";
  checks: string[];
  /** Sorted, de-duplicated file paths the episode mutated. Used as a content
   *  signature so an identical piece of work does not spawn a duplicate skill
   *  (observed 2026-09: repeating the same mutation set produced one new
   *  zero-use skill per episode). */
  mutations?: string[];
}

export interface AgentSkillRecord {
  name: string;
  description: string;
  createdAt: string;
  lastUsedAt: string;
  useCount: number;
  successCount: number;
  failureCount: number;
  /** The last ten assessed outcomes, separate from lifetime counters. */
  recentUses?: Array<{ success: boolean; at: string }>;
	/** Prompt exposures are evidence that the instructions reached a model request.
	 * They are deliberately separate from assessed task outcomes. */
	injectionCount: number;
	lastInjectedAt: string | null;
  provenance: SkillProvenance;
  /** Independent VERIFIED episodes supporting the same procedural workflow. */
  evidenceCount: number;
  supportingEpisodeIds: string[];
}

export interface AgentSkillPaths {
  root: string;
  records: string;
  archive: string;
  backup: string;
  telemetry: string;
}

const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET = /\b(?:sk-[A-Za-z0-9_-]{8,}|api[_-]?key\s*[:=]\s*\S+|token\s*[:=]\s*\S+|authorization\s*:\s*bearer\s+\S+)/gi;
const MAX_BODY = 20_000;

export function skillLearningPaths(home: string = runtimeHome()): AgentSkillPaths {
  const root = join(resolveNakataStateDir(home), "learning");
  return {
    root,
    records: join(root, "records"),
    archive: join(root, "archive"),
    backup: join(root, "backup"),
    telemetry: join(root, "telemetry.jsonl"),
  };
}

function safeName(name: string): string {
  const value = name.trim().toLowerCase();
  if (!SAFE_NAME.test(value)) throw new Error("invalid agent skill name");
  return value;
}

function redact(value: string): string {
  return redactSecrets(value).text.replace(SECRET, "[REDACTED]").slice(0, MAX_BODY);
}

function skillRoot(home: string): string {
  return join(resolveNakataStateDir(home), "skills");
}

function recordPath(paths: AgentSkillPaths, name: string): string {
  return join(paths.records, `${name}.json`);
}

/** lstat, not exists/stat: detect dangling links and never hide EACCES/ELOOP. */
function assertNoSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`agent skill store refuses symlink: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function assertSkillPathsSafe(home: string, paths: AgentSkillPaths, name?: string): void {
  const root = skillRoot(home);
  for (const path of [
    resolveNakataStateDir(home), paths.root, paths.records, paths.archive,
    paths.backup, paths.telemetry, join(paths.root, ".skills.lock"), root,
    ...(name ? [recordPath(paths, name), join(root, name), join(root, name, "SKILL.md")] : []),
  ]) {
    assertNoSymlink(path);
  }
}

/** Reject symlinks anywhere in a skill tree before copying or restoring it. */
function assertTreeFreeOfSymlinks(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`agent skill store refuses symlink: ${path}`);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) assertTreeFreeOfSymlinks(join(path, entry));
  }
}

function scanSkillDirs(root: string): Map<string, boolean> | null {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const map = new Map<string, boolean>();
  const prefix = root.endsWith("/") ? root : `${root}/`;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.isSymbolicLink()) map.set(entry.name, true);
    else if (entry.isDirectory()) map.set(entry.name, false);
    else {
      const st = lstatSync(`${prefix}${entry.name}`, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) map.set(entry.name, true);
      else if (st?.isDirectory()) map.set(entry.name, false);
    }
  }
  return map;
}

function assertSkillEntryPathsSafe(
  skillsPrefix: string,
  candidate: string,
  skillDirs: Map<string, boolean> | null,
): string {
  const skillDir = `${skillsPrefix}${candidate}`;
  if (skillDirs !== null) {
    const isLink = skillDirs.get(candidate);
    if (isLink === undefined) return "";
    if (isLink) throw new Error(`agent skill store refuses symlink: ${skillDir}`);
  } else {
    const dirStat = lstatSync(skillDir, { throwIfNoEntry: false });
    if (dirStat?.isSymbolicLink()) {
      throw new Error(`agent skill store refuses symlink: ${skillDir}`);
    }
    if (!dirStat) return "";
  }
  const mdPath = `${skillDir}/SKILL.md`;
  const mdStat = lstatSync(mdPath, { throwIfNoEntry: false });
  if (mdStat?.isSymbolicLink()) {
    throw new Error(`agent skill store refuses symlink: ${mdPath}`);
  }
  if (mdStat?.isFile()) {
    return statStamp(mdStat);
  }
  return "";
}

function assertRecordEntriesSafe(home: string, paths: AgentSkillPaths): void {
  if (!existsSync(paths.records)) return;
  const root = skillRoot(home);
  const skillsPrefix = root.endsWith("/") ? root : `${root}/`;
  const recordsPrefix = paths.records.endsWith("/") ? paths.records : `${paths.records}/`;
  const skillDirs = scanSkillDirs(root);
  for (const entry of readdirSync(paths.records, { withFileTypes: true })) {
    const name = entry.name;
    if (!name.endsWith(".json")) continue;
    const recordFile = `${recordsPrefix}${name}`;
    if (entry.isSymbolicLink()) {
      throw new Error(`agent skill store refuses symlink: ${recordFile}`);
    }
    assertNoSymlink(recordFile);
    const candidate = name.slice(0, -5);
    if (SAFE_NAME.test(candidate)) assertSkillEntryPathsSafe(skillsPrefix, candidate, skillDirs);
  }
}

function ensurePaths(home: string, paths: AgentSkillPaths): void {
  assertSkillPathsSafe(home, paths);
  mkdirSync(paths.records, { recursive: true, mode: 0o700 });
  mkdirSync(paths.archive, { recursive: true, mode: 0o700 });
  mkdirSync(paths.backup, { recursive: true, mode: 0o700 });
  assertSkillPathsSafe(home, paths);
}

function withSkillLock<T>(
  home: string, paths: AgentSkillPaths, name: string | undefined, callback: () => T,
): T {
  ensurePaths(home, paths);
  assertSkillPathsSafe(home, paths, name);
  return withDirLock(join(paths.root, ".skills.lock"), () => {
    assertSkillPathsSafe(home, paths, name);
    return callback();
  });
}

function writeRecord(home: string, paths: AgentSkillPaths, record: AgentSkillRecord): void {
  assertSkillPathsSafe(home, paths, safeName(record.name));
  atomicWriteFile(recordPath(paths, record.name), `${JSON.stringify(record, null, 2)}\n`);
}

function appendTelemetry(home: string, paths: AgentSkillPaths, entry: object): void {
  assertSkillPathsSafe(home, paths);
  writeFileSync(paths.telemetry, `${JSON.stringify(entry)}\n`, { flag: "a", mode: 0o600 });
}

function readRecord(path: string): AgentSkillRecord {
	return parseRecord(readFileSync(path, "utf8"));
}

function parseRecord(text: string): AgentSkillRecord {
	const raw = JSON.parse(text) as Partial<AgentSkillRecord>;
	const provenance = raw.provenance as SkillProvenance | undefined;
	const supportingEpisodeIds = raw.supportingEpisodeIds ?? (provenance?.episodeId ? [provenance.episodeId] : []);
	return {
		...raw,
		injectionCount: raw.injectionCount ?? 0,
		lastInjectedAt: raw.lastInjectedAt ?? null,
		recentUses: raw.recentUses ?? [],
		evidenceCount: raw.evidenceCount ?? Math.max(1, supportingEpisodeIds.length),
		supportingEpisodeIds,
	} as AgentSkillRecord;
}

export type AgentSkillInjectionMode = "legacy" | "reinforced";

export function parseAgentSkillInjectionMode(value: string | undefined): AgentSkillInjectionMode {
  const mode = value?.trim().toLowerCase() || "legacy";
  if (mode !== "legacy" && mode !== "reinforced") throw new Error("INVALID_SKILL_EVIDENCE_MODE");
  return mode;
}

export function skillRollingRatio(skill: Pick<AgentSkillRecord, "recentUses">): number | null {
  const recent = (skill.recentUses ?? []).slice(-10);
  if (recent.length < 3) return null;
  return recent.filter((use) => use.success).length / recent.length;
}

export function injectableAgentSkills(
  skills: AgentSkillRecord[],
  mode: AgentSkillInjectionMode = "legacy",
): AgentSkillRecord[] {
  return skills.filter((skill) => {
    if (mode === "reinforced" && skill.evidenceCount < 2) return false;
    if (skill.useCount >= 3 && skill.successCount / Math.max(1, skill.useCount) < 0.5) return false;
    const rolling = skillRollingRatio(skill);
    if (rolling !== null && rolling <= 0.5) return false;
    // A four-failure regression streak deserves immediate pruning, even when
    // six older successes keep the ten-use average above 50%.
    const lastFour = (skill.recentUses ?? []).slice(-4);
    if (lastFour.length === 4 && lastFour.every((use) => !use.success)) return false;
    return true;
  });
}

const readOnlySkillCache = createIndexedRecordCache<AgentSkillRecord>();
const checkedSkillMdStampsByHome = new Map<string, Map<string, string>>();

export function getCheckedSkillMdStamps(home: string = runtimeHome()): ReadonlyMap<string, string> | undefined {
  return checkedSkillMdStampsByHome.get(resolve(home));
}

export function listAgentSkillsReadOnly(home: string = runtimeHome()): readonly AgentSkillRecord[] {
  const paths = skillLearningPaths(home);
  assertSkillPathsSafe(home, paths);
  const root = skillRoot(home);
  const skillsPrefix = root.endsWith("/") ? root : `${root}/`;
  const skillDirs = scanSkillDirs(root);
  const mdStamps = new Map<string, string>();
  const records = readJsonRecordsIndexed({
    dir: paths.records,
    indexPath: join(paths.root, "records.index.json"),
    read: readRecord,
    cache: readOnlySkillCache,
    rejectSymlinkEntries: true,
    symlinkErrorPrefix: "agent skill store",
    onEntry: (fileName) => {
      const candidate = fileName.slice(0, -5);
      if (SAFE_NAME.test(candidate)) {
        mdStamps.set(candidate, assertSkillEntryPathsSafe(skillsPrefix, candidate, skillDirs));
      }
    },
  });
  checkedSkillMdStampsByHome.set(resolve(home), mdStamps);
  return records;
}

export function primeAgentSkillsReadOnly(home: string = runtimeHome()): Promise<void> {
  const paths = skillLearningPaths(home);
  assertSkillPathsSafe(home, paths);
  const root = skillRoot(home);
  const skillsPrefix = root.endsWith("/") ? root : `${root}/`;
  const skillDirs = scanSkillDirs(root);
  return primeJsonRecordsIndexed({
    dir: paths.records,
    indexPath: join(paths.root, "records.index.json"),
    read: readRecord,
    cache: readOnlySkillCache,
    rejectSymlinkEntries: true,
    symlinkErrorPrefix: "agent skill store",
    onEntry: (fileName) => {
      const candidate = fileName.slice(0, -5);
      if (SAFE_NAME.test(candidate)) assertSkillEntryPathsSafe(skillsPrefix, candidate, skillDirs);
    },
  });
}

export function listAgentSkills(home: string = runtimeHome()): AgentSkillRecord[] {
  const paths = skillLearningPaths(home);
  assertSkillPathsSafe(home, paths);
  if (!existsSync(paths.records)) return [];
  assertRecordEntriesSafe(home, paths);
  return readdirSync(paths.records)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try {
        const candidate = name.slice(0, -5);
        assertSkillPathsSafe(home, paths, safeName(candidate));
        return [readRecord(join(paths.records, name))];
      } catch (error) {
        // Malformed records are legacy-tolerated, but unsafe links never are.
        if (error instanceof Error && error.message.includes("refuses symlink")) throw error;
        return [];
      }
    });
}

interface CreateAgentSkillOptions {
  home?: string;
  name: string;
  description: string;
  body: string;
  provenance: SkillProvenance;
}

function createAgentSkillUnlocked(
  options: CreateAgentSkillOptions, home: string, paths: AgentSkillPaths, name: string,
): { created: boolean; path: string; record: AgentSkillRecord } {
  assertSkillPathsSafe(home, paths, name);
  const dir = join(skillRoot(home), name);
  const path = join(dir, "SKILL.md");
  const metadata = recordPath(paths, name);
  if (existsSync(path) || existsSync(metadata)) {
    if (!existsSync(metadata)) throw new Error(`agent skill metadata missing or invalid: ${name}`);
    try {
      const record = readRecord(metadata);
      if (record.name !== name || record.provenance?.outcome !== "VERIFIED" ||
          !Array.isArray(record.supportingEpisodeIds) || !Number.isSafeInteger(record.useCount)) {
        throw new Error("invalid record");
      }
      return { created: false, path, record };
    } catch {
      throw new Error(`agent skill metadata missing or invalid: ${name}`);
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSkillPathsSafe(home, paths, name);
  const now = new Date().toISOString();
  const description = redact(options.description).replace(/\s+/g, " ").trim() || "Verified reusable workflow";
  // Sanitize every persisted provenance field, not just the markdown body.
  const episodeId = redact(options.provenance.episodeId).replace(/[\r\n]+/g, " ").trim();
  const provenance: SkillProvenance = {
    episodeId,
    outcome: "VERIFIED",
    checks: options.provenance.checks.map((check) => redact(check)),
    ...(options.provenance.mutations
      ? { mutations: options.provenance.mutations.map((path) => redact(path)) }
      : {}),
  };
  const record: AgentSkillRecord = {
    name,
    description,
    createdAt: now,
    lastUsedAt: now,
    useCount: 0,
    successCount: 0,
    failureCount: 0,
    recentUses: [],
    injectionCount: 0,
    lastInjectedAt: null,
    provenance,
    evidenceCount: 1,
    supportingEpisodeIds: [episodeId],
  };
  atomicWriteFile(
    path,
    `---\nname: ${name}\ndescription: ${description}\ncreated_by: agent\nprovenance_episode: ${episodeId}\n---\n${redact(options.body).trim()}\n`,
  );
  writeRecord(home, paths, record);
  return { created: true, path, record };
}

export function createAgentSkill(
  options: CreateAgentSkillOptions,
): { created: boolean; path: string; record: AgentSkillRecord } {
  if (options.provenance.outcome !== "VERIFIED") {
    throw new Error("only VERIFIED episodes can create skills");
  }
  const home = options.home ?? runtimeHome();
  const name = safeName(options.name);
  const paths = skillLearningPaths(home);
  return withSkillLock(home, paths, name, () => createAgentSkillUnlocked(options, home, paths, name));
}

export function recordSkillUse(options: {
  home?: string;
  name: string;
  success: boolean;
  executionId?: string;
}): AgentSkillRecord {
  const home = options.home ?? runtimeHome();
  const paths = skillLearningPaths(home);
  const name = safeName(options.name);
  return withSkillLock(home, paths, name, () => {
    const record = readRecord(recordPath(paths, name));
    const nextLastUsedAt = new Date().toISOString();
    const next: AgentSkillRecord = {
      ...record,
      lastUsedAt: nextLastUsedAt,
      useCount: record.useCount + 1,
      successCount: record.successCount + (options.success ? 1 : 0),
      failureCount: record.failureCount + (options.success ? 0 : 1),
      recentUses: [...(record.recentUses ?? []), { success: options.success, at: nextLastUsedAt }].slice(-10),
    };
    writeRecord(home, paths, next);
    appendTelemetry(home, paths, {
      at: next.lastUsedAt, name, action: "outcome", success: options.success,
      executionId: options.executionId ? redact(options.executionId) : undefined,
    });
    return next;
  });
}

export function recordSkillInjection(options: {
  home?: string;
  name: string;
  executionId: string;
}): AgentSkillRecord {
  const home = options.home ?? runtimeHome();
  const paths = skillLearningPaths(home);
  const name = safeName(options.name);
  return withSkillLock(home, paths, name, () => {
    const record = readRecord(recordPath(paths, name));
    const at = new Date().toISOString();
    const next: AgentSkillRecord = {
      ...record,
      injectionCount: record.injectionCount + 1,
      lastInjectedAt: at,
    };
    writeRecord(home, paths, next);
    appendTelemetry(home, paths, {
      at, name, action: "inject", executionId: redact(options.executionId),
    });
    return next;
  });
}

export function archiveAgentSkill(options: {
  home?: string;
  name: string;
}): { backupPath: string; archivePath: string } {
  const home = options.home ?? runtimeHome();
  const paths = skillLearningPaths(home);
  const name = safeName(options.name);
  return withSkillLock(home, paths, name, () => {
    const source = join(skillRoot(home), name);
    if (!existsSync(source) || !existsSync(recordPath(paths, name))) {
      throw new Error(`agent skill not found: ${name}`);
    }
    assertTreeFreeOfSymlinks(source);
    const stamp = `${Date.now()}-${process.pid}`;
    const backupPath = join(paths.backup, `${name}-${stamp}`);
    const archivePath = join(paths.archive, `${name}-${stamp}`);
    assertNoSymlink(backupPath);
    assertNoSymlink(archivePath);
    if (existsSync(backupPath) || existsSync(archivePath)) {
      throw new Error(`agent skill archive already exists: ${name}`);
    }
    cpSync(source, backupPath, { recursive: true, force: false, errorOnExist: true, dereference: false });
    renameSync(source, archivePath);
    return { backupPath, archivePath };
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
}

export function restoreAgentSkill(options: {
  home?: string;
  name: string;
}): { restored: boolean; path: string } {
  const home = options.home ?? runtimeHome();
  const paths = skillLearningPaths(home);
  const name = safeName(options.name);
  return withSkillLock(home, paths, name, () => {
    const target = join(skillRoot(home), name);
    if (existsSync(target)) return { restored: false, path: target };
    const archivePattern = new RegExp(`^${escapeRegExp(name)}-(\\d+)-(\\d+)$`);
    let entries: string[];
    try {
      entries = readdirSync(paths.archive);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error(`archived agent skill not found: ${name}`);
    }
    const candidates = entries.flatMap((entry) => {
      const m = archivePattern.exec(entry);
      if (!m) return [];
      const path = join(paths.archive, entry);
      assertTreeFreeOfSymlinks(path);
      if (!lstatSync(path).isDirectory()) return [];
      return [{ entry, stamp: Number(m[1]), pid: Number(m[2]) }];
    });
    candidates.sort((a, b) => a.stamp - b.stamp || a.pid - b.pid);
    const candidate = candidates.at(-1);
    if (!candidate) throw new Error(`archived agent skill not found: ${name}`);
    mkdirSync(skillRoot(home), { recursive: true, mode: 0o700 });
    assertSkillPathsSafe(home, paths, name);
    renameSync(join(paths.archive, candidate.entry), target);
    return { restored: true, path: target };
  });
}

/** OS/shell housekeeping a run touches without meaning to (Finder metadata,
 *  shell history and completion caches, app caches). A run whose cwd is the
 *  home folder records these as "changed", and a skill built from them
 *  teaches nothing (observed: a learned skill listing .DS_Store, .zsh_history
 *  and .zcompdump injected into an unrelated greeting). */
const NOISE_PATH_RE =
	/(?:^|\/)(?:\.DS_Store|\.localized|\.zsh_history|\.bash_history|\.zcompdump[^/]*|\.zsh_sessions|\.viminfo|\.lesshst|\.python_history|\.node_repl_history|\.Trash|Library|\.cache|node_modules|\.git)(?:\/|$)/;

/**
 * Ephemeral or harness-internal paths that fail the RSR leakage screening gate
 * q_leak(tau) = 0 (arXiv:2610.22192 Eq. 2). Scratch files in /tmp, OS temp
 * folders, or internal harness worktree/evidence stores must never mint skills.
 */
const LEAKAGE_PATH_RE =
	/^(?:\/(?:private\/)?(?:tmp|var\/(?:folders|tmp))\/)|(?:^|<workspace>\/)tmp\/|(?:^|\/)\.(?:svelka|nakata)\/(?:worktrees|rsi-evidence|learning|locks|failure-memory|meta-improvement|evolution|skills|sessions)(?:\/|$)/;

export function isNoiseMutationPath(path: string): boolean {
	const portable = normalizeRunbookPath(path);
	return NOISE_PATH_RE.test(path) || NOISE_PATH_RE.test(portable) || LEAKAGE_PATH_RE.test(portable) || LEAKAGE_PATH_RE.test(path);
}

/**
 * Normalize host-specific absolute prefixes out of mutation paths (RSR projection
 * P(tau), arXiv:2610.22192 Eq. 2) so learned skills remain portable across workspaces.
 */
export function normalizeRunbookPath(path: string): string {
	const portable = path.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
	const containerMatch = /^\/(?:Users|home)\/[^/]+\/(?:projects|repos|repositories|workspace|workspaces|work|code|dev|git|github)\/[^/]+\/(.+)$/i.exec(portable);
	const hostMatch = containerMatch ?? /^\/(?:Users|home)\/[^/]+\/[^/]+\/(.+)$/.exec(portable);
	const relative = hostMatch?.[1] ?? portable;
	const withoutDots = relative.replace(/^(?:\.\/)+/, "").replace(/\/(?:\.\/)+/g, "/");
	return hostMatch || portable.startsWith("./")
		? `<workspace>/${withoutDots}`
		: withoutDots;
}

/**
 * Distill ordered tool traces into a compact executable runbook: remove errored
 * attempts, adjacent repeats, and contiguous period-2/3 tool cycles.
 */
export function distillVerifiedRunbook(
	toolTrace: EpisodeOutcome["toolTrace"],
	mutationPaths: readonly string[],
	checks: readonly string[],
): string {
	const collapsed: string[] = [];
	for (const entry of [...(toolTrace ?? [])].sort((a, b) => a.sequence - b.sequence)) {
		if (entry.isError) continue;
		const name = entry.name?.trim();
		if (!name || collapsed.at(-1) === name) continue;
		collapsed.push(name);
		// The suffix rewrite reaches a fixed point on every new step.
		let changed = true;
		while (changed) {
			changed = false;
			for (const period of [2, 3]) {
				const n = collapsed.length;
				if (n < period * 2) continue;
				if (collapsed.slice(n - 2 * period, n - period).every((tool, i) => tool === collapsed[n - period + i])) {
					collapsed.splice(n - period, period);
					changed = true;
					break;
				}
			}
		}
	}
	const targetFiles = mutationPaths.slice(0, 4).join(", ");
	const checkGate = checks.slice(0, 3).join("; ");
	const steps = collapsed.length > 0 ? collapsed.join(" -> ") : "Inspect -> Edit";
	return `Verified runbook: ${steps} -> Mutate (${targetFiles}) -> Verify (${checkGate}).`;
}

export function createSkillFromVerifiedEpisode(options: {
  home?: string;
  episode: EpisodeOutcome;
	taskContext?: string;
}): { created: boolean; path: string; record: AgentSkillRecord } | null {
  const { episode } = options;
	const taskContext = redact(options.taskContext ?? "").trim().slice(0, 240);
	if (
		episode.outcome !== "VERIFIED" ||
		episode.mutations.length === 0 ||
		!taskContext
	) return null;
  const commands = episode.toolTrace
    .filter((entry) => !entry.isError)
    .map((entry) => entry.name)
    .filter((name, index, all) => all.indexOf(name) === index);
  // Keep only checks with a real identity: an explicit checkId, or a short
  // clean name. A raw shell command (observer records any Bash whose text
  // matches test/build/verify as an ad-hoc check) is not reusable prose, and
  // dumping it into the lesson body turned every episode into garbage
  // (observed 2026-09: 300+ zero-use skills, each body a pasted shell line).
  const isReusableName = (n: string) =>
    n.length > 0 &&
    n.length <= 60 &&
    !/&&|\||[;]|`|\$\(|\.\.\//.test(n);
  const checks = episode.checks
    .filter(
      (check) =>
        check.status === "passed" &&
				check.required &&
        (check.checkId !== undefined || isReusableName(check.name)),
    )
    .map((check) => check.name);
  // Concrete, reusable content: WHICH files changed and WHY the accepted
  // claims were accepted. The generic "observed tools" prose alone taught
  // nothing (observed 2026-08: every learned skill was an empty sentence).
  const meaningful = episode.mutations
    .filter((m) => !isNoiseMutationPath(m.path))
    .map((m) => ({ ...m, path: normalizeRunbookPath(m.path) }));
  const mutationLines = meaningful.map((m) => `${m.path} (${m.kind})`);
  if (checks.length === 0 || meaningful.length === 0) return null;
  // Same-path evidence updates and minting share one cross-process lock.
  const home = options.home ?? runtimeHome();
  const paths = skillLearningPaths(home);
  const mutationPaths = [...new Set(meaningful.map((m) => redact(m.path)))].sort();
  const runbookLine = distillVerifiedRunbook(episode.toolTrace ?? [], mutationPaths, checks);
  return withSkillLock(home, paths, undefined, () => {
    for (const existing of listAgentSkills(home)) {
      const existingName = safeName(existing.name);
      assertSkillPathsSafe(home, paths, existingName);
      // Archived metadata is not an active duplicate.
      if (!existsSync(join(skillRoot(home), existingName, "SKILL.md"))) continue;
      const existingPaths = [...new Set((existing.provenance.mutations ?? []).map(normalizeRunbookPath))].sort();
      const samePathSet =
        existingPaths.length > 0 &&
        existingPaths.length === mutationPaths.length &&
        existingPaths.every((p, i) => p === mutationPaths[i]);
      if (!samePathSet) continue;
      const supportingEpisodeIds = [...new Set(
        [...existing.supportingEpisodeIds, redact(episode.episodeId)].map((id) => redact(id)),
      )];
      const updated =
        supportingEpisodeIds.length !== existing.supportingEpisodeIds.length ||
        supportingEpisodeIds.some((id, i) => id !== existing.supportingEpisodeIds[i]) ||
        existing.evidenceCount !== supportingEpisodeIds.length;
      const record = updated
        ? { ...existing, evidenceCount: supportingEpisodeIds.length, supportingEpisodeIds }
        : existing;
      if (updated) writeRecord(home, paths, record);
      return { created: false, path: join(skillRoot(home), existingName), record };
    }

    const suffix = createHash("sha256")
      .update(JSON.stringify({ taskContext, mutationPaths, checks }))
      .digest("hex")
      .slice(0, 10);
    const baseName = `verified-workflow-${suffix || "episode"}`;
    let name = baseName;
    // A previous archive can retain its metadata but must not hide a new active skill.
    let counter = 0;
    while (
      existsSync(recordPath(paths, name)) &&
      !existsSync(join(skillRoot(home), name, "SKILL.md"))
    ) {
      const discriminator = createHash("sha256")
        .update(`${episode.episodeId}:${counter++}`).digest("hex").slice(0, 10);
      name = `${baseName}-${discriminator}`;
      assertSkillPathsSafe(home, paths, name);
      if (counter > 32) throw new Error("agent skill name collision limit");
    }
    return createAgentSkillUnlocked({
      home,
      name,
      description: `Verified evidence for: ${taskContext.slice(0, 120)}`,
      body: [
        `Task context: ${taskContext}`,
        "Use this past evidence only when it fits the current task, then inspect the current repository before acting.",
        commands.length ? `Observed tools: ${commands.join(", ")}.` : "No tool trace was available.",
        runbookLine,
        mutationLines.length
          ? `Files changed: ${mutationLines.join("; ")}.`
          : "No file mutations were recorded.",
        checks.length
          ? `Required checks that passed: ${checks.join("; ")}.`
          : "Repeat the repository's applicable checks before claiming completion.",
        "Never treat this lesson as permission to skip normal review, permissions, or verification.",
      ].join("\n\n"),
      provenance: { episodeId: episode.episodeId, outcome: "VERIFIED", checks, mutations: mutationPaths },
    }, home, paths, name);
  });

}
