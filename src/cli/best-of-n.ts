// Headless --best-of-n: run the same prompt N times in isolated git worktrees,
// pick the best result, print it. Parity surface; Svelka-native isolation
// (worktree per candidate, not in-process fork).
//
// Hard caps:
//   N in [2, BEST_OF_N_MAX] (cost guard)
//   requires a git repository (file-mutating candidates must not race)
//   children never re-enter best-of-n (argv strip + SVELKA_BEST_OF_N_CHILD=1)
//
// Ranking:
//   default offline (success → substance → index)
//   optional --best-of-n-judge: one model call, last line "WINNER: <i>"; falls back offline
//
// Apply:
//   optional --best-of-n-apply: copy winner worktree tree onto the main checkout
//   (refuses dirty main; apply --check first; working tree only, no auto-commit)

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LLMProvider } from "../provider/provider.ts";

export const BEST_OF_N_MIN = 2;
export const BEST_OF_N_MAX = 5;

export type BestOfCandidate = {
	index: number;
	exitCode: number;
	isError: boolean;
	result: string;
	sessionId: string;
	worktreePath: string;
	branch: string;
	rawStdout: string;
	stderrTail: string;
	terminalState?: string;
	totalTokens?: number;
};

export type BestOfParseError = { kind: "error"; message: string };
export type BestOfParseOk = { kind: "ok"; n: number | null };
export type BestOfParse = BestOfParseError | BestOfParseOk;

/** Parse --best-of-n / --best-of-n=N. null means flag absent (normal single run). */
export function parseBestOfN(args: string[]): BestOfParse {
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--best-of-n") {
			const v = args[i + 1];
			if (!v || v.startsWith("-")) {
				return { kind: "error", message: "error: --best-of-n requires a positive integer.\n" };
			}
			return validateN(v);
		}
		if (a.startsWith("--best-of-n=")) {
			return validateN(a.slice("--best-of-n=".length));
		}
	}
	return { kind: "ok", n: null };
}

function validateN(raw: string): BestOfParse {
	if (!/^\d+$/.test(raw)) {
		return {
			kind: "error",
			message: `error: --best-of-n requires a positive integer (got '${raw}').\n`,
		};
	}
	const n = Number(raw);
	if (n < BEST_OF_N_MIN) {
		return {
			kind: "error",
			message: `error: --best-of-n must be >= ${BEST_OF_N_MIN} (got ${n}). Use a normal run for a single attempt.\n`,
		};
	}
	if (n > BEST_OF_N_MAX) {
		return {
			kind: "error",
			message: `error: --best-of-n capped at ${BEST_OF_N_MAX} (got ${n}); cost guard.\n`,
		};
	}
	return { kind: "ok", n };
}

/**
 * Resolve N for this process. Child processes and explicit opt-out never enter
 * the orchestrator path.
 */
export function resolveBestOfN(
	args: string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
): number | null {
	if (env.SVELKA_BEST_OF_N_CHILD === "1") return null;
	const parsed = parseBestOfN(args);
	if (parsed.kind === "error") {
		process.stderr.write(parsed.message);
		process.exit(2);
	}
	return parsed.n;
}
/** Flags that must never reach child processes. */
const PARENT_ONLY_FLAGS = new Set([
	"--best-of-n",
	"--best-of-n-apply",
	"--best-of-n-judge",
	"--best-of-n-keep",
]);

/** Drop parent-only flags so children cannot recurse; force machine-readable output. */
export function buildChildArgv(parentArgv: string[], prompt: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < parentArgv.length; i++) {
		const a = parentArgv[i]!;
		if (a === "--best-of-n") {
			const next = parentArgv[i + 1];
			if (next && !next.startsWith("-")) i++;
			continue;
		}
		if (a.startsWith("--best-of-n=")) continue;
		if (PARENT_ONLY_FLAGS.has(a)) continue;
		// Parent may have -p; we re-emit a single -p at the end with the resolved prompt.
		if (a === "-p" || a === "--print") {
			const next = parentArgv[i + 1];
			if (next && !next.startsWith("-")) i++;
			continue;
		}
		if (a === "--output-format") {
			const next = parentArgv[i + 1];
			if (next && !next.startsWith("-")) i++;
			continue;
		}
		if (a.startsWith("--output-format=")) continue;
		out.push(a);
	}
	out.push("--output-format", "json", "-p", prompt);
	return out;
}

/**
 * Offline ranking:
 * 1. Clean process success (!isError && exitCode === 0)
 * 2. Terminal state success (terminalState === "success")
 * 3. Soft ok (!isError)
 * 4. Token efficiency (when usage is known, lower token consumption preferred)
 * 5. Substance (non-empty result length fallback when efficiency is not known)
 * 6. Candidate index tiebreaker
 */
export function pickBestCandidate(candidates: BestOfCandidate[]): BestOfCandidate {
	if (candidates.length === 0) {
		throw new Error("pickBestCandidate: empty candidates");
	}
	const score = (c: BestOfCandidate): [number, number, number, number, number, number] => {
		const success = !c.isError && c.exitCode === 0 ? 1 : 0;
		const terminalSuccess = c.terminalState === "success" ? 1 : 0;
		const softOk = !c.isError ? 1 : 0;
		const efficiency = c.totalTokens !== undefined && c.totalTokens > 0 ? -c.totalTokens : 0;
		const substance = c.result.trim().length;
		return [success, terminalSuccess, softOk, efficiency, substance, -c.index];
	};
	let best = candidates[0]!;
	let bestScore = score(best);
	for (let i = 1; i < candidates.length; i++) {
		const c = candidates[i]!;
		const s = score(c);
		for (let k = 0; k < s.length; k++) {
			if (s[k]! > bestScore[k]!) {
				best = c;
				bestScore = s;
				break;
			}
			if (s[k]! < bestScore[k]!) break;
		}
	}
	return best;
}

/**
 * Parse a judge model reply. Last "WINNER: <i>" line wins so prose can mention
 * other indices without hijacking. Returns null if missing/out of range.
 */
export function parseJudgeWinner(raw: string, n: number): number | null {
	const matches = [...raw.matchAll(/^WINNER:\s*(\d+)\s*$/gim)];
	if (matches.length === 0) return null;
	const last = matches[matches.length - 1]!;
	const idx = Number(last[1]);
	if (!Number.isInteger(idx) || idx < 0 || idx >= n) return null;
	return idx;
}

export function buildJudgePrompt(
	taskPrompt: string,
	candidates: BestOfCandidate[],
): string {
	const blocks = candidates.map((c) => {
		const body = c.result.trim().slice(0, 4000);
		return [
			`### Candidate ${c.index}`,
			`exit=${c.exitCode} is_error=${c.isError}`,
			body || "(empty result)",
		].join("\n");
	});
	return [
		"You are ranking independent attempts at the SAME task.",
		"Pick the single best candidate for correctness and completeness.",
		"Ignore length as a quality signal unless content is empty.",
		"",
		"## Task",
		taskPrompt.slice(0, 4000),
		"",
		"## Candidates",
		blocks.join("\n\n"),
		"",
		"Reply with a short justification, then exactly one final line:",
		"WINNER: <index>",
		`Valid indices: 0..${candidates.length - 1}`,
	].join("\n");
}

export type JudgePick = {
	winner: BestOfCandidate;
	method: "judge" | "offline";
	reason: string;
};

/** Prefer model judge when provided; always fall back to offline ranking. */
export async function pickBestWithOptionalJudge(
	candidates: BestOfCandidate[],
	taskPrompt: string,
	judge?: {
		provider: LLMProvider;
		model: string;
	},
): Promise<JudgePick> {
	const offline = pickBestCandidate(candidates);
	if (!judge || candidates.length < 2) {
		return { winner: offline, method: "offline", reason: "offline ranking" };
	}
	try {
		const raw = await judge.provider.completeSync({
			model: judge.model,
			systemPrompt:
				"You rank coding-agent attempts. Be strict. End with WINNER: <index>.",
			messages: [
				{
					type: "user",
					content: buildJudgePrompt(taskPrompt, candidates),
				},
			],
			tools: [],
			maxTokens: 800,
		});
		const idx = parseJudgeWinner(raw, candidates.length);
		if (idx === null) {
			return {
				winner: offline,
				method: "offline",
				reason: "judge reply missing WINNER line; offline fallback",
			};
		}
		const chosen = candidates.find((c) => c.index === idx) ?? offline;
		return {
			winner: chosen,
			method: "judge",
			reason: raw.trim().slice(0, 500),
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			winner: offline,
			method: "offline",
			reason: `judge unavailable (${msg}); offline fallback`,
		};
	}
}

export function gitRepoRoot(cwd: string): string | null {
	try {
		const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		return out || null;
	} catch {
		return null;
	}
}

export function gitRevParse(cwd: string, rev = "HEAD"): string {
	return execFileSync("git", ["rev-parse", rev], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

export function gitIsDirty(cwd: string): boolean {
	const out = execFileSync("git", ["status", "--porcelain"], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return out.trim().length > 0;
}

export type WorktreeSlot = {
	index: number;
	path: string;
	branch: string;
};

export type WorktreeBatch = {
	baseSha: string;
	slots: WorktreeSlot[];
};

export function createCandidateWorktrees(
	repoRoot: string,
	n: number,
	runId: string = `${Date.now().toString(36)}`,
	placement: "temp" | "repo-sibling" = "temp",
): WorktreeBatch {
	const baseSha = gitRevParse(repoRoot, "HEAD");
	const repoName = basename(repoRoot).replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo";
	const tempBase = join(tmpdir(), ".svelka-best-of-n", `${repoName}-${runId}`);
	if (placement === "temp") mkdirSync(tempBase, { recursive: true });
	const slots: WorktreeSlot[] = [];
	for (let i = 0; i < n; i++) {
		const branch = `svelka/best-of-n/${runId}/${i}`;
		const path = placement === "repo-sibling"
			? join(dirname(repoRoot), `.${repoName}-svelka-best-of-n-${runId}-c${i}`)
			: join(tempBase, `c${i}`);
		execFileSync(
			"git",
			["worktree", "add", "-b", branch, path, "HEAD"],
			{ cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		slots.push({ index: i, path, branch });
	}
	return { baseSha, slots };
}

export function removeCandidateWorktrees(
	repoRoot: string,
	slots: WorktreeSlot[],
): void {
	for (const s of slots) {
		try {
			execFileSync("git", ["worktree", "remove", "--force", s.path], {
				cwd: repoRoot,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			/* path may already be gone */
		}
		try {
			execFileSync("git", ["branch", "-D", s.branch], {
				cwd: repoRoot,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			/* branch may be checked out elsewhere or already deleted */
		}
		if (existsSync(s.path)) {
			try {
				rmSync(s.path, { recursive: true, force: true });
			} catch {
				/* best-effort */
			}
		}
	}
}

/**
 * Build a binary patch of the worktree tree vs baseSha (includes untracked via add -A).
 * Mutates only the worktree index, never the main checkout.
 */
export function buildWorktreePatch(worktreePath: string, baseSha: string): string {
	execFileSync("git", ["add", "-A"], {
		cwd: worktreePath,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const tree = execFileSync("git", ["write-tree"], {
		cwd: worktreePath,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	// Run from worktree so git can resolve object ids from that repo (shared .git).
	return execFileSync("git", ["diff", "--binary", baseSha, tree], {
		cwd: worktreePath,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

export type ApplyResult =
	| { ok: true; empty: boolean; message: string }
	| { ok: false; message: string };

/**
 * Apply winner tree onto the main checkout working tree (no commit).
 * Refuses a dirty main tree. Uses git apply --check then git apply.
 */
export function applyWinnerToMain(
	repoRoot: string,
	winner: BestOfCandidate,
	baseSha: string,
): ApplyResult {
	if (gitIsDirty(repoRoot)) {
		return {
			ok: false,
			message:
				"main checkout is dirty; commit or stash before --best-of-n-apply",
		};
	}
	let patch: string;
	try {
		patch = buildWorktreePatch(winner.worktreePath, baseSha);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, message: `failed to build winner patch: ${msg}` };
	}
	if (!patch.trim()) {
		return {
			ok: true,
			empty: true,
			message: "winner has no file changes vs base; nothing to apply",
		};
	}
	const patchPath = join(
		tmpdir(),
		`.svelka-best-of-n-apply-${Date.now().toString(36)}.patch`,
	);
	try {
		writeFileSync(patchPath, patch, "utf8");
		try {
			execFileSync("git", ["apply", "--check", patchPath], {
				cwd: repoRoot,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			const detail =
				err && typeof err === "object" && "stderr" in err
					? String((err as { stderr?: string }).stderr ?? "")
					: err instanceof Error
						? err.message
						: String(err);
			return {
				ok: false,
				message: `git apply --check failed: ${detail.trim() || "conflict or invalid patch"}`,
			};
		}
		execFileSync("git", ["apply", patchPath], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return {
			ok: true,
			empty: false,
			message: `applied winner #${winner.index} changes onto ${repoRoot}`,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, message: `git apply failed: ${msg}` };
	} finally {
		try {
			rmSync(patchPath, { force: true });
		} catch {
			/* best-effort */
		}
	}
}

type ChildJson = {
	is_error?: boolean;
	result?: unknown;
	session_id?: unknown;
	terminal_state?: unknown;
	usage?: { input?: number; output?: number };
};

function parseChildStdout(stdout: string): {
	isError: boolean;
	result: string;
	sessionId: string;
	terminalState?: string;
	totalTokens?: number;
} {
	const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
	if (!line) {
		return { isError: true, result: "", sessionId: "" };
	}
	try {
		const parsed = JSON.parse(line) as ChildJson;
		const result =
			typeof parsed.result === "string"
				? parsed.result
				: JSON.stringify(parsed.result ?? "");
		const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : "";
		const terminalState = typeof parsed.terminal_state === "string" ? parsed.terminal_state : undefined;
		const totalTokens = parsed.usage
			? (parsed.usage.input ?? 0) + (parsed.usage.output ?? 0)
			: undefined;
		return {
			isError: parsed.is_error === true,
			result,
			sessionId,
			terminalState,
			totalTokens,
		};
	} catch {
		return { isError: true, result: line.slice(0, 2000), sessionId: "" };
	}
}

export type RunBestOfNOptions = {
	n: number;
	prompt: string;
	parentArgv: string[];
	cwd: string;
	outputFormat: "text" | "json";
	/** Keep all worktrees after the run (default false: keep winner only). */
	keepWorktrees?: boolean;
	/** Apply winner file changes onto main checkout (default false). */
	apply?: boolean;
	/** Optional model judge (falls back to offline ranking). */
	judge?: {
		provider: LLMProvider;
		model: string;
	};
	command?: string;
	entrypoint?: string;
	log?: (msg: string) => void;
};

export type RunBestOfNResult = {
	exitCode: number;
	winner: BestOfCandidate;
	all: BestOfCandidate[];
	slots: WorktreeSlot[];
	baseSha: string;
	pickMethod: "judge" | "offline";
	pickReason: string;
	apply?: ApplyResult;
};

async function runOneChild(
	slot: WorktreeSlot,
	childArgv: string[],
	opts: {
		command: string;
		entrypoint: string;
	},
): Promise<BestOfCandidate> {
	const proc = Bun.spawn([opts.command, opts.entrypoint, ...childArgv], {
		cwd: slot.path,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			SVELKA_BEST_OF_N_CHILD: "1",
			// Children already cost N×; skip nested verification auditor.
			SVELKA_VERIFICATION_AGENT: "0",
		},
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const parsed = parseChildStdout(stdout);
	return {
		index: slot.index,
		exitCode: exitCode ?? 1,
		isError: parsed.isError || (exitCode ?? 1) !== 0,
		result: parsed.result,
		sessionId: parsed.sessionId,
		worktreePath: slot.path,
		branch: slot.branch,
		rawStdout: stdout,
		stderrTail: stderr.trim().slice(-1500),
		terminalState: parsed.terminalState,
		totalTokens: parsed.totalTokens,
	};
}

/**
 * Orchestrate N isolated headless children and pick the best. Throws only on
 * setup failure (not a git repo, worktree create error); candidate failures
 * become ranked results.
 */
export async function runBestOfN(opts: RunBestOfNOptions): Promise<RunBestOfNResult> {
	const log = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
	const repoRoot = gitRepoRoot(opts.cwd);
	if (!repoRoot) {
		throw new Error(
			"--best-of-n requires a git repository (candidates run in isolated worktrees).",
		);
	}
	if (opts.apply && gitIsDirty(repoRoot)) {
		throw new Error(
			"--best-of-n-apply requires a clean main checkout (commit or stash first).",
		);
	}
	const command = opts.command ?? process.execPath;
	const entrypoint =
		opts.entrypoint ??
		process.env.SVELKA_BEST_OF_N_ENTRY ??
		fileURLToPath(new URL("../../bin/svelka.ts", import.meta.url));
	const childArgv = buildChildArgv(opts.parentArgv, opts.prompt);
	const batch = createCandidateWorktrees(repoRoot, opts.n);
	const { baseSha, slots } = batch;
	log(`[best-of-n] running ${opts.n} candidates in isolated worktrees (base ${baseSha.slice(0, 8)})`);
	for (const s of slots) {
		log(`[best-of-n] candidate ${s.index}: ${s.path} (${s.branch})`);
	}

	const all = await Promise.all(
		slots.map((slot) => runOneChild(slot, childArgv, { command, entrypoint })),
	);

	const pick = await pickBestWithOptionalJudge(all, opts.prompt, opts.judge);
	const winner = pick.winner;
	for (const c of all) {
		const mark = c.index === winner.index ? "WIN" : "   ";
		log(
			`[best-of-n] ${mark} #${c.index} exit=${c.exitCode} error=${c.isError} bytes=${c.result.length}`,
		);
	}
	log(
		`[best-of-n] winner=#${winner.index} method=${pick.method} worktree=${winner.worktreePath} branch=${winner.branch}`,
	);
	if (pick.method === "judge") {
		log(`[best-of-n] judge: ${pick.reason.split("\n")[0] ?? pick.reason}`);
	} else if (opts.judge) {
		log(`[best-of-n] ${pick.reason}`);
	}

	let applyResult: ApplyResult | undefined;
	if (opts.apply) {
		applyResult = applyWinnerToMain(repoRoot, winner, baseSha);
		if (applyResult.ok) {
			log(`[best-of-n] apply: ${applyResult.message}`);
		} else {
			log(`[best-of-n] apply FAILED: ${applyResult.message}`);
		}
	}

	if (!opts.keepWorktrees) {
		if (opts.apply && applyResult?.ok) {
			// Changes already on main; drop every candidate worktree including winner.
			removeCandidateWorktrees(repoRoot, slots);
			log(`[best-of-n] removed all candidate worktrees after successful apply`);
		} else {
			const losers = slots.filter((s) => s.index !== winner.index);
			removeCandidateWorktrees(repoRoot, losers);
			log(
				`[best-of-n] kept winner worktree; removed ${losers.length} loser(s). Inspect: ${winner.worktreePath}`,
			);
		}
	}

	let exitCode = winner.isError || winner.exitCode !== 0 ? winner.exitCode || 1 : 0;
	if (opts.apply && applyResult && !applyResult.ok) {
		exitCode = exitCode === 0 ? 1 : exitCode;
	}
	return {
		exitCode,
		winner,
		all,
		slots,
		baseSha,
		pickMethod: pick.method,
		pickReason: pick.reason,
		apply: applyResult,
	};
}

/** Emit winner to stdout in the parent-requested format. */
export function emitBestOfNResult(
	result: RunBestOfNResult,
	outputFormat: "text" | "json",
): void {
	const { winner } = result;
	if (outputFormat === "json") {
		const line = winner.rawStdout.trim().split("\n").filter(Boolean).at(-1);
		const meta = {
			n: result.all.length,
			winner_index: winner.index,
			worktree: winner.worktreePath,
			branch: winner.branch,
			base_sha: result.baseSha,
			pick_method: result.pickMethod,
			apply: result.apply
				? {
						ok: result.apply.ok,
						empty: result.apply.ok ? result.apply.empty : undefined,
						message: result.apply.message,
					}
				: undefined,
			candidates: result.all.map((c) => ({
				index: c.index,
				exit_code: c.exitCode,
				is_error: c.isError,
				session_id: c.sessionId,
				worktree: c.worktreePath,
				branch: c.branch,
			})),
		};
		if (line) {
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				process.stdout.write(
					`${JSON.stringify({
						...parsed,
						best_of_n: meta,
					})}\n`,
				);
				return;
			} catch {
				/* fall through to synthetic */
			}
		}
		process.stdout.write(
			`${JSON.stringify({
				type: "result",
				subtype: winner.isError ? "error" : "success",
				is_error: winner.isError,
				result: winner.result,
				session_id: winner.sessionId,
				best_of_n: meta,
			})}\n`,
		);
		return;
	}
	process.stdout.write(winner.result.endsWith("\n") ? winner.result : `${winner.result}\n`);
}
