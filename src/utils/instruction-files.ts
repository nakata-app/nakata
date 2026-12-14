// Project & user instruction discovery (the instruction-files system-prompt section).
// Loads project rules, development-loop policy and verified candidate lessons
// by walking the working directory up to the effective HOME — never above it.
// The HOME boundary is what makes an overridden HOME (sandbox, test harness,
// container) mean something; the separate ~/.nakata user scope is intentionally
// not discovered.
// Duplicates collapse by realpath and by content so the same rules under two
// names inject once.
//
// Budget: a hard total char cap (default 12_000, ~3k tokens) keeps a bloated
// user-level legacy product instruction files from eating the whole context. Prefer project (more
// specific) over user; within the same type prefer later files (cwd-near).

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nakataEnv } from "../compat/nakata-env.ts";

export type MemoryFileInfo = {
	path: string;
	type: string;
};

// Recognized instruction filenames, in injection order within a directory.
// Learned evidence comes first: explicit AGENTS/CLAUDE rules retain precedence
// and budget priority. legacy product instruction files remains intentionally undiscovered.
const MEMORY_FILENAMES = [
	".svelka/learning/development-lessons.md",
	"SELF_IMPROVING.md",
	"AGENTS.md",
	"CLAUDE.md",
];

// Skip any single instruction file larger than this (OOM / prompt-blowup guard).
const MAX_MEMORY_FILE_BYTES = 1_000_000;

// Default total chars for file bodies, including truncation markers. Section
// headings, paths, separators, and the budget notice are additional overhead.
// Override with NAKATA_INSTRUCTION_BUDGET (legacy NAKATA_INSTRUCTION_BUDGET also works). 0 = unlimited.
export const DEFAULT_INSTRUCTION_BUDGET_CHARS = 12_000;

function isFile(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isFile();
	} catch {
		return false;
	}
}

/**
 * Discover project instruction files from the filesystem root down to `cwd`,
 * so a deeper (more specific) file
 * is injected after, and can override, a shallower one. Duplicates are removed.
 */
export async function getMemoryFiles(
	cwd: string = process.cwd(),
): Promise<MemoryFileInfo[]> {
	const out: MemoryFileInfo[] = [];
	const seen = new Set<string>();
	const add = (path: string, type: string): void => {
		if (!isFile(path)) return;
		// Dedup by realpath, not the literal path, so a symlinked CLAUDE.md→AGENTS.md
		// (or a doubly-reachable file) is injected once. Keep the FIRST path seen so
		// the user-before-project order and tag still win.
		let key: string;
		try {
			key = realpathSync(path);
		} catch {
			key = path;
		}
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ path, type });
	};

	// User scope devre disi: birebir parity icin sadece project scope.
	// Global dosya yok, sadece proje zinciri.

	// Project scope: ancestors of cwd, root-first so cwd's own files come last.
	const chain: string[] = [];
	let dir = cwd;
	// The effective HOME is the isolation boundary. An overridden HOME (sandbox,
	// test harness, container) must actually mean something: an isolated process
	// that reads instruction files from the real user's home is not isolated at
	// all. So the walk never leaves the effective home — cwd itself is always
	// eligible (a sandbox pointed at a project may still read that project's own
	// rules), but its ancestors above the boundary are not.
	//
	// Deliberate consequence: running from outside HOME (`/opt/x`, `/tmp/x`)
	// discovers only cwd's files, not the ancestors above it. Repos live under
	// HOME; the isolation guarantee is worth more than a stray `/AGENTS.md`.
	const effectiveHome = (() => {
		try {
			return realpathSync(homedir());
		} catch {
			return homedir();
		}
	})();
	const homePrefix = effectiveHome.endsWith("/") ? effectiveHome : `${effectiveHome}/`;
	const resolve = (p: string): string => {
		try {
			return realpathSync(p);
		} catch {
			return p;
		}
	};
	// Guard against a pathological symlink loop with a hard depth cap.
	for (let i = 0; i < 64; i++) {
		const resolved = resolve(dir);
		const insideHome = resolved === effectiveHome || `${resolved}/`.startsWith(homePrefix);
		if (i > 0 && !insideHome) break;
		chain.push(dir);
		if (resolved === effectiveHome) break;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	chain.reverse();
	for (const d of chain) {
		for (const name of MEMORY_FILENAMES) add(join(d, name), "project");
	}
	return out;
}

/** Hook for filtering which discovered files actually get injected. Identity. */
export function filterInjectedMemoryFiles(
	files: MemoryFileInfo[],
): MemoryFileInfo[] {
	return files;
}

/** Resolve the instruction section char budget from env. 0 = unlimited. */
export function resolveInstructionBudgetChars(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = nakataEnv("INSTRUCTION_BUDGET", env)?.trim();
	if (raw !== undefined && raw !== "") {
		const n = Number(raw);
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) return DEFAULT_INSTRUCTION_BUDGET_CHARS;
		return n;
	}
	// Lean defaults tighter so a 34k legacy product instruction files does not dominate micro-tasks.
	const lean = (() => {
		const v = nakataEnv("LEAN", env)?.trim().toLowerCase();
		return v === "1" || v === "true" || v === "yes" || v === "on";
	})();
	return lean ? 4_000 : DEFAULT_INSTRUCTION_BUDGET_CHARS;
}

type PreparedBlock = {
	path: string;
	type: string;
	content: string;
	/** Discovery index: higher = more specific (cwd-near / later). */
	index: number;
};

type BudgetedBlock = PreparedBlock & { retainedChars: number };

/**
 * Pick blocks under a char budget. Prefer project over user, then higher index
 * (more specific). Fill highest-priority first; if a single block still exceeds
 * remaining budget, truncate it with a marker.
 */
export function applyInstructionBudget(
	blocks: PreparedBlock[],
	budgetChars: number,
): { kept: BudgetedBlock[]; truncated: boolean; rawChars: number; keptChars: number } {
	const rawChars = blocks.reduce((n, b) => n + b.content.length, 0);
	if (budgetChars <= 0 || rawChars <= budgetChars) {
		return { kept: blocks.map((b) => ({ ...b, retainedChars: b.content.length })), truncated: false, rawChars, keptChars: rawChars };
	}

	// Priority: project > user, then higher discovery index.
	const ranked = blocks
		.map((b, i) => ({ b, i }))
		.sort((a, b) => {
			const ta = a.b.type === "project" ? 1 : 0;
			const tb = b.b.type === "project" ? 1 : 0;
			if (ta !== tb) return tb - ta;
			return b.b.index - a.b.index;
		});

	const selected: Array<{ b: PreparedBlock; content: string; retainedChars: number }> = [];
	let used = 0;
	for (const { b } of ranked) {
		const remaining = budgetChars - used;
		if (b.content.length <= remaining) {
			selected.push({ b, content: b.content, retainedChars: b.content.length });
			used += b.content.length;
		} else {
			const marker =
				"\n\n[…truncated by NAKATA_INSTRUCTION_BUDGET; raise the limit or slim this file…]";
			const room = Math.max(0, remaining - marker.length);
			if (room < 40) break;
			selected.push({
				b,
				content: b.content.slice(0, room) + marker,
				retainedChars: room,
			});
			used += room + marker.length;
			break;
		}
	}

	// Restore discovery order for stable, readable injection.
	selected.sort((a, b) => a.b.index - b.b.index);
	const kept = selected.map(({ b, content, retainedChars }) => ({ ...b, content, retainedChars }));
	const keptChars = kept.reduce((n, b) => n + b.content.length, 0);
	return { kept, truncated: true, rawChars, keptChars };
}

/** Shared disk snapshot for prompt rendering and /budget diagnostics. */
export function analyzeInstructionFiles(
	files: MemoryFileInfo[],
	budgetChars: number = resolveInstructionBudgetChars(),
) {
	// Collapse identical content reached via two different paths (e.g. a project
	// that copies AGENTS.md to CLAUDE.md) so the same rules aren't injected twice.
	const seenContent = new Set<string>();
	const prepared: PreparedBlock[] = [];
	for (let index = 0; index < files.length; index++) {
		const f = files[index]!;
		let content: string;
		try {
			if (statSync(f.path).size > MAX_MEMORY_FILE_BYTES) continue;
			content = readFileSync(f.path, "utf8").trim();
		} catch {
			continue;
		}
		if (!content || seenContent.has(content)) continue;
		seenContent.add(content);
		prepared.push({ path: f.path, type: f.type, content, index });
	}
	const budget = applyInstructionBudget(
		prepared,
		budgetChars,
	);
	const { kept, truncated, rawChars, keptChars } = budget;
	if (kept.length === 0) return { prepared, ...budget, section: "" };

	const blocks = kept.map(
		(b) => `Contents of ${b.path} (${b.type}):\n\n${b.content}`,
	);
	let out =
		"# Project & User Instructions\n\n" +
		"The following instruction files are in effect. Follow them.\n\n" +
		blocks.join("\n\n---\n\n");
	if (truncated) {
		out +=
			`\n\n[instruction budget] kept ~${keptChars} of ~${rawChars} chars ` +
			`(NAKATA_INSTRUCTION_BUDGET=${budgetChars}). Prefer project-local rules; ` +
			`slim the discovered AGENTS.md/CLAUDE.md files or raise the budget.`;
	}
	return { prepared, ...budget, section: out };
}

/** Render discovered instruction files into the instruction section, or "". */
export function getInstructionSection(
	files: MemoryFileInfo[],
	budgetChars: number = resolveInstructionBudgetChars(),
): string {
	return analyzeInstructionFiles(files, budgetChars).section;
}

/** @deprecated, kept for backward compat; use getInstructionSection. */
export const getInstructionFiles = getInstructionSection;
