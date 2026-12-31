// Instruction Compiler — repository context provider (§9, §57).
//
// Supplies GROUND-TRUTH repo facts and repo-enforced rules to the compiler so
// the compiled instruction references reality instead of fabricating it (§10).
// It never copies whole files into the prompt (§57): it extracts a few relevant
// rule lines and compact facts. Cheap and deterministic (§35) — no LLM.

import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";

function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	return new Promise((resolvePromise, reject) => {
		execFile("git", args, { cwd, signal, timeout: 2_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
			if (signal?.aborted) reject(signal.reason);
			else resolvePromise(error ? null : stdout);
		});
	});
}

const RULE_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".svelka/rules.md"] as const;
const LOCK_FILES = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"] as const;
/** Lines that read like an enforceable rule get surfaced; prose is skipped. */
const RULE_HINT = /\b(must|never|always|do not|don'?t|only|use|prefer|require|forbidden|no )\b/i;

const MAX_CACHE_ENTRIES = 64;
const FACTS_CACHE_TTL_MS = 2_000;

interface RulesCacheEntry {
	sig: string;
	rules: string[];
}

interface FactsCacheEntry {
	sig: string;
	cachedAt: number;
	facts: string[];
}

const rulesCache = new Map<string, RulesCacheEntry>();
const factsCache = new Map<string, FactsCacheEntry>();

function safeStatSig(path: string): string {
	try {
		const s = statSync(path, { bigint: true });
		return `1:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
	} catch {
		return "0";
	}
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
	if (map.has(key)) map.delete(key);
	else if (map.size >= MAX_CACHE_ENTRIES) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

function computeRulesSignature(cwd: string): string {
	return `${safeStatSig(join(cwd, RULE_FILES[0]))}|${safeStatSig(join(cwd, RULE_FILES[1]))}|${safeStatSig(join(cwd, RULE_FILES[2]))}|${safeStatSig(join(cwd, RULE_FILES[3]))}`;
}

/** Resolve `.git` directory for normal repos and worktrees so HEAD/index/ref
 *  mutations invalidate cached git facts immediately. */
function findGitDir(cwd: string): string | null {
	let dir = resolve(cwd);
	for (let depth = 0; depth < 32; depth++) {
		const dotGit = join(dir, ".git");
		try {
			const s = statSync(dotGit);
			if (s.isDirectory()) return dotGit;
			if (s.isFile()) {
				const raw = readFileSync(dotGit, "utf8");
				const match = raw.match(/^gitdir:\s*(.+)$/m);
				if (match?.[1]) return resolve(dir, match[1].trim());
				return null;
			}
		} catch {
			// not here; walk up
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function computeGitWatchSignature(cwd: string): string {
	const cwdSig = safeStatSig(cwd);
	const lockSig = `${safeStatSig(join(cwd, LOCK_FILES[0]))}|${safeStatSig(join(cwd, LOCK_FILES[1]))}|${safeStatSig(join(cwd, LOCK_FILES[2]))}|${safeStatSig(join(cwd, LOCK_FILES[3]))}|${safeStatSig(join(cwd, LOCK_FILES[4]))}`;
	const gitDir = findGitDir(cwd);
	if (!gitDir) return `${cwdSig}|${lockSig}|nogit`;

	const headPath = join(gitDir, "HEAD");
	const headSig = safeStatSig(headPath);
	const indexSig = safeStatSig(join(gitDir, "index"));
	let refSig = "0";
	let packedRefsSig = "0";
	try {
		const headContent = readFileSync(headPath, "utf8").trim();
		if (headContent.startsWith("ref:")) {
			const refName = headContent.slice(4).trim();
			let commonDir = gitDir;
			try {
				const commonRel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
				if (commonRel) commonDir = resolve(gitDir, commonRel);
			} catch {
				// standard repo (no commondir file)
			}
			const localRefSig = safeStatSig(join(gitDir, refName));
			refSig = localRefSig !== "0" ? localRefSig : safeStatSig(join(commonDir, refName));
			packedRefsSig = safeStatSig(join(commonDir, "packed-refs"));
		}
	} catch {
		// HEAD unreadable
	}
	return `${cwdSig}|${lockSig}|${gitDir}|${headSig}|${indexSig}|${refSig}|${packedRefsSig}`;
}

/** Clear cached repository rules and facts (all entries or one cwd). */
export function clearRepositoryContextCache(cwd?: string): void {
	if (cwd === undefined) {
		rulesCache.clear();
		factsCache.clear();
		return;
	}
	const prefix = `${cwd}\0`;
	for (const key of rulesCache.keys()) {
		if (key.startsWith(prefix)) rulesCache.delete(key);
	}
	for (const key of factsCache.keys()) {
		if (key.startsWith(prefix)) factsCache.delete(key);
	}
}

/** Extract a bounded set of rule-like lines from repo instruction files (§57).
 *  Keeps it small: at most `max` lines total, deduped, trimmed. */
export function extractRepositoryRules(cwd: string, max = 8): string[] {
	const cacheKey = `${cwd}\0${max}`;
	const sig = computeRulesSignature(cwd);
	const cached = rulesCache.get(cacheKey);
	if (cached && cached.sig === sig) {
		return [...cached.rules];
	}

	const rules: string[] = [];
	const seen = new Set<string>();
	for (const file of RULE_FILES) {
		const path = join(cwd, file);
		let content = "";
		try {
			content = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		for (const rawLine of content.split("\n")) {
			const line = rawLine.replace(/^[-*#>\s]+/, "").trim();
			if (line.length < 8 || line.length > 160) continue;
			if (!RULE_HINT.test(line)) continue;
			const key = line.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			rules.push(line);
			if (rules.length >= max) {
				setBounded(rulesCache, cacheKey, { sig, rules });
				return [...rules];
			}
		}
	}
	setBounded(rulesCache, cacheKey, { sig, rules });
	return [...rules];
}

function parsePorcelainV2BranchStatus(stdout: string): { branch: string | null; dirtyCount: number } {
	let branch: string | null = null;
	let isInitial = false;
	let dirtyCount = 0;

	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line.length === 0) continue;
		if (line.startsWith("# ")) {
			if (line === "# branch.oid (initial)") {
				isInitial = true;
			} else if (line.startsWith("# branch.head ")) {
				const head = line.slice("# branch.head ".length).trim();
				if (head && head !== "(detached)" && head !== "HEAD") {
					branch = head;
				}
			}
			continue;
		}
		dirtyCount++;
	}

	return { branch: isInitial ? null : branch, dirtyCount };
}

function detectPackageManagerFact(cwd: string): string | null {
	if (safeStatSig(join(cwd, "bun.lock")) !== "0" || safeStatSig(join(cwd, "bun.lockb")) !== "0") {
		return "Uses bun (bun.lock present).";
	}
	if (safeStatSig(join(cwd, "pnpm-lock.yaml")) !== "0") return "Uses pnpm (pnpm-lock.yaml present).";
	if (safeStatSig(join(cwd, "yarn.lock")) !== "0") return "Uses yarn (yarn.lock present).";
	if (safeStatSig(join(cwd, "package-lock.json")) !== "0") return "Uses npm (package-lock.json present).";
	return null;
}

/** A few compact, verifiable repo facts (§9). Package manager + current branch
 *  + whether the tree is dirty. Deliberately minimal; the coding agent inspects
 *  deeper itself rather than the compiler pre-fabricating architecture (§10). */
export async function gatherRepositoryFacts(cwd: string, options: { signal?: AbortSignal } = {}): Promise<string[]> {
	options.signal?.throwIfAborted();

	const cacheKey = `${cwd}\0${process.env.PATH ?? ""}`;
	const sig = computeGitWatchSignature(cwd);
	const cached = factsCache.get(cacheKey);
	if (cached && cached.sig === sig && Date.now() - cached.cachedAt < FACTS_CACHE_TTL_MS) {
		return [...cached.facts];
	}

	const facts: string[] = [];
	const pmFact = detectPackageManagerFact(cwd);
	if (pmFact) facts.push(pmFact);

	const statusOutput = await git(
		["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
		cwd,
		options.signal,
	);
	if (statusOutput !== null) {
		const { branch, dirtyCount } = parsePorcelainV2BranchStatus(statusOutput);
		if (branch) facts.push(`Current branch: ${branch}.`);
		if (dirtyCount > 0) {
			facts.push(`Working tree has ${dirtyCount} uncommitted change(s) — preserve unrelated edits.`);
		}
		const postSig = computeGitWatchSignature(cwd);
		setBounded(factsCache, cacheKey, { sig: postSig, cachedAt: Date.now(), facts });
	}
	return [...facts];
}
