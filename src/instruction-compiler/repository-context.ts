// Instruction Compiler — repository context provider (§9, §57).
//
// Supplies GROUND-TRUTH repo facts and repo-enforced rules to the compiler so
// the compiled instruction references reality instead of fabricating it (§10).
// It never copies whole files into the prompt (§57): it extracts a few relevant
// rule lines and compact facts. Cheap and deterministic (§35) — no LLM.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";

function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, signal, timeout: 2_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
			if (signal?.aborted) reject(signal.reason);
			else resolve(error ? null : stdout.trim());
		});
	});
}

const RULE_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".svelka/rules.md"];
/** Lines that read like an enforceable rule get surfaced; prose is skipped. */
const RULE_HINT = /\b(must|never|always|do not|don'?t|only|use|prefer|require|forbidden|no )\b/i;

/** Extract a bounded set of rule-like lines from repo instruction files (§57).
 *  Keeps it small: at most `max` lines total, deduped, trimmed. */
export function extractRepositoryRules(cwd: string, max = 8): string[] {
	const rules: string[] = [];
	const seen = new Set<string>();
	for (const file of RULE_FILES) {
		const path = join(cwd, file);
		if (!existsSync(path)) continue;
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
			if (rules.length >= max) return rules;
		}
	}
	return rules;
}

/** A few compact, verifiable repo facts (§9). Package manager + current branch
 *  + whether the tree is dirty. Deliberately minimal; the coding agent inspects
 *  deeper itself rather than the compiler pre-fabricating architecture (§10). */
export async function gatherRepositoryFacts(cwd: string, options: { signal?: AbortSignal } = {}): Promise<string[]> {
	options.signal?.throwIfAborted();
	const facts: string[] = [];

	// Package manager, inferred from lockfiles (a real, checkable fact).
	if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) facts.push("Uses bun (bun.lock present).");
	else if (existsSync(join(cwd, "pnpm-lock.yaml"))) facts.push("Uses pnpm (pnpm-lock.yaml present).");
	else if (existsSync(join(cwd, "yarn.lock"))) facts.push("Uses yarn (yarn.lock present).");
	else if (existsSync(join(cwd, "package-lock.json"))) facts.push("Uses npm (package-lock.json present).");

	const [branch, status] = await Promise.all([
		git(["rev-parse", "--abbrev-ref", "HEAD"], cwd, options.signal),
		git(["status", "--porcelain"], cwd, options.signal),
	]);
	if (branch && branch !== "HEAD") facts.push(`Current branch: ${branch}.`);
	if (status) {
		const count = status.split("\n").length;
		facts.push(`Working tree has ${count} uncommitted change(s) — preserve unrelated edits.`);
	}
	return facts;
}
