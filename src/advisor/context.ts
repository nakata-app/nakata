// Svelka Advisor — read-only evidence context.
//
// The advisor must be able to independently verify the worker's claims instead
// of trusting the checkpoint summary. This module is that evidence surface, and
// it is READ-ONLY BY CONSTRUCTION: it exposes get_* / read_file only. There is
// no write/exec/commit path here, so an advisor wired to this object literally
// cannot mutate the repo (enforced by a test).
//
// Evidence is pulled ON DEMAND (getDiff, readFile) so a huge repo is never
// loaded wholesale into a reasoning context. Diff/test collection shell out to
// git in read-only mode; failures degrade to an explanatory string, never throw.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint } from "./types.ts";

export interface AdvisorContextOptions {
	/** Repo root; all file reads are confined to this subtree. */
	root: string;
	store: AdvisorStore;
	/** Cap for a single read_file, in bytes. Keeps a giant file out of context. */
	maxFileBytes?: number;
	/** Optional recent agent-event provider (wired by the harness). */
	recentEvents?: (limit: number) => Promise<Array<Record<string, unknown>>>;
}

const DEFAULT_MAX_FILE_BYTES = 128 * 1024;

function git(root: string, args: string[]): { ok: boolean; out: string } {
	const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
	if (r.status !== 0) return { ok: false, out: (r.stderr || r.stdout || "").trim() };
	return { ok: true, out: r.stdout };
}

/**
 * The read-only evidence API handed to the advisor (directly in-process for the
 * manual provider, and re-exposed over MCP for a remote provider). Every method
 * is a pure read.
 */
export class AdvisorContext {
	private readonly root: string;
	private readonly store: AdvisorStore;
	private readonly maxFileBytes: number;
	private readonly recentEventsFn?: (limit: number) => Promise<Array<Record<string, unknown>>>;

	constructor(opts: AdvisorContextOptions) {
		this.root = resolve(opts.root);
		this.store = opts.store;
		this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
		this.recentEventsFn = opts.recentEvents;
	}

	/** The full checkpoint record. */
	getCheckpoint(id: string): AdvisorCheckpoint | undefined {
		return this.store.getCheckpoint(id);
	}

	/** The goal string for a checkpoint. */
	getGoal(id: string): string | undefined {
		return this.store.getCheckpoint(id)?.goal;
	}

	/** The worker's plan text, if any. */
	getWorkerPlan(id: string): string | undefined {
		return this.store.getCheckpoint(id)?.workerPlan;
	}

	/** Repo-relative paths the worker reported changing. */
	getChangedFiles(id: string): string[] {
		return this.store.getCheckpoint(id)?.changedFiles ?? [];
	}

	/**
	 * Independent diff evidence (NOT the worker's word). Defaults to unstaged +
	 * staged working-tree changes. Optionally scoped to specific paths.
	 */
	getDiff(paths?: string[]): string {
		const args = ["diff", "--no-color", "HEAD"];
		if (paths && paths.length) args.push("--", ...paths);
		const r = git(this.root, args);
		if (!r.ok) return `# diff unavailable: ${r.out || "git error"}`;
		return r.out.length ? r.out : "# (no changes vs HEAD)";
	}

	/**
	 * Test results. In M1 we surface what the worker recorded on the checkpoint;
	 * a live re-run belongs to a worker tool, not the read-only advisor.
	 */
	getTestResults(id: string): { passed?: number; failed?: number; summary?: string } | undefined {
		return this.store.getCheckpoint(id)?.tests;
	}

	/**
	 * Read a file, confined to the repo root and byte-capped. Path traversal
	 * outside root is rejected. Returns an explanatory string on any error
	 * (never throws) so advisor reasoning is not derailed by a bad path.
	 */
	readFile(pathInput: string): string {
		const abs = isAbsolute(pathInput) ? resolve(pathInput) : resolve(this.root, pathInput);
		const rel = relative(this.root, abs);
		if (rel.startsWith("..") || isAbsolute(rel)) {
			return `# refused: "${pathInput}" is outside the repo root`;
		}
		if (!existsSync(abs)) return `# not found: ${pathInput}`;
		try {
			const size = statSync(abs).size;
			if (size > this.maxFileBytes) {
				return `# too large (${size} bytes > ${this.maxFileBytes}); read a slice via the worker Read tool`;
			}
			return readFileSync(abs, "utf8");
		} catch (e) {
			return `# read error: ${(e as Error).message}`;
		}
	}

	/** Recent agent events, when the harness wired a provider; else empty. */
	async getRecentAgentEvents(limit = 50): Promise<Array<Record<string, unknown>>> {
		if (!this.recentEventsFn) return [];
		try {
			return await this.recentEventsFn(limit);
		} catch {
			return [];
		}
	}
}
