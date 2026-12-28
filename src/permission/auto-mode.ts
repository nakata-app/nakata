// Svelka Auto Mode, yolo-classifier.
//
// When enabled, the permission engine's DEFAULT fallback ask (a tool call that
// matched no allow/deny/ask rule and no special mode) is upgraded to "allow" for
// calls a deterministic risk classifier deems SAFE. It is layered AFTER the full
// pipeline, so it can ONLY ever upgrade the engine's own default "ask", never an
// explicit deny (returned far earlier and absolute), never an explicit allow, and
// never an explicit ask rule (toolRule/pathRule/shellRule ask) or a plan-mode ask
// (all of those return before the default-ask point). Off by default; opt in via
// SVELKA_AUTO_MODE=1, --auto/--auto-mode, or settings.permissions.mode =
// "autoMode" (all normalized to one truth by isAutoApprovalActive, see
// auto-approval.ts).
//
// FAIL-SAFE GUARANTEE (Agent -1 audit P0): the engine honours this classifier's
// verdict. A `risky` result is NOT auto-approved — it falls through to the normal
// human `ask`. There is no blanket "everything else → allow" fallthrough that
// could neutralise a `risky` verdict; Agent/MCP/unknown/arbitrary-bash calls all
// stay ask under auto mode.
//
// SAFETY: the classifier is an ALLOWLIST (fail-safe). Anything it does not
// positively recognise as safe is "risky" → stays ask. Stage 1 (this file) is
// fully deterministic and approves ONLY in-workspace file edits, the dominant
// autonomous-coding friction and the lowest-risk auto-approval. A model-backed
// two-stage confirm is a documented future
// extension and is deliberately NOT wired here: it would add an async hop to the
// security path and cannot be verified offline.

import { homedir } from "node:os";
import { posix } from "node:path";
import {
	isExternalWriteBash,
	isFilesystemEditBashAllowed,
	isReadOnlyBashCommand,
} from "./shell-classifier.ts";

export type AutoRisk = "safe" | "risky";

export type AutoModeDecision = {
	risk: AutoRisk;
	reason: string;
};

export type AutoModeClassifierInput = {
	toolName: string;
	/** "edit" for Write/Edit/MultiEdit/NotebookEdit, "read" for Read, else null. */
	fileType: "edit" | "read" | null;
	/** Literal file-path arg (already extracted by the engine), if any. */
	filePath?: string;
	/**
	 * The symlink-resolved real on-disk target of filePath, or undefined when it
	 * could not be resolved. Lets a cwd-internal symlink that escapes the
	 * workspace be classified RISKY even when the literal path looks contained.
	 */
	realTarget?: string;
	/** Absolute (literal) working directory the call is scoped to. */
	cwd: string;
	/**
	 * The symlink-resolved (canonical) cwd. realTarget is canonical, so it must be
	 * compared against the canonical cwd, otherwise a macOS firmlink (/var ->
	 * /private/var) makes a legitimate in-cwd write look like an escape. Falls back
	 * to cwd when the cwd itself can't be resolved.
	 */
	realCwd: string;
	/** Raw Bash command string when toolName === "Bash". */
	command?: string;
};

// Normalize a path to a single forward-slash convention BEFORE posix parsing.
export const toSlash = (p: string): string => p.replace(/\\/g, "/");

// True for both posix-absolute ("/x") and Windows drive-absolute ("C:/x", "//server/share").
export const isAbsSlash = (q: string): boolean =>
	posix.isAbsolute(q) || /^[A-Za-z]:\//.test(q) || q.startsWith("//");

/** True iff `target` is the cwd itself or strictly inside it (segment-safe). */
function isInsideCwd(target: string, cwd: string): boolean {
	const t = posix.normalize(toSlash(target)).replace(/\/+$/, "");
	const base = posix.normalize(toSlash(cwd)).replace(/\/+$/, "");
	return t === base || t.startsWith(`${base}/`);
}

/** Make a literal path absolute against cwd (expand ~), collapse double slashes. */
function toAbs(p: string, cwd: string): string {
	let q = toSlash(p);
	if (q === "~") q = homedir();
	else if (q.startsWith("~/")) q = `${homedir()}/${q.slice(2)}`;
	const abs = isAbsSlash(q) ? q : posix.join(toSlash(cwd), q);
	return abs.replace(/\/{2,}/g, "/");
}

/** Paths holding credentials or private keys that Auto mode must always gate. */
function isSensitivePath(target: string): boolean {
	const norm = posix.normalize(toSlash(target)).toLowerCase();
	const segs = norm.split("/").filter(Boolean);
	const base = segs[segs.length - 1] ?? "";
	if (
		base === ".env" ||
		(base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample")) ||
		base === ".npmrc" ||
		base === ".netrc" ||
		base === "id_rsa" ||
		base === "id_ed25519" ||
		base === "authorized_keys" ||
		base.endsWith(".pem") ||
		base.endsWith(".key") ||
		base.endsWith(".p12") ||
		base.endsWith(".keystore")
	) {
		return true;
	}
	return segs.includes(".ssh") || segs.includes(".gnupg") || (segs.includes(".aws") && base === "credentials");
}

const SAFE_ORCHESTRATION_TOOLS = new Set([
	"Agent",
	"Workflow",
	"Zeus",
	"Fleet",
	"Nest",
	"BashOutput",
	"KillShell",
	"TodoWrite",
	"Schedule",
	"AskUserQuestion",
	"Task",
	"TaskCreate",
	"TaskUpdate",
	"TaskList",
	"TaskGet",
]);

const LOCAL_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"branch",
	"checkout",
	"switch",
	"add",
	"commit",
	"stash",
	"merge",
	"rebase",
	"cherry-pick",
	"tag",
	"rev-parse",
	"ls-files",
	"fetch",
	"restore",
	"worktree",
]);

const LOCAL_DEV_RUNNERS = new Set([
	"bun",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"vitest",
	"jest",
	"pytest",
	"python",
	"python3",
	"uv",
	"cargo",
	"go",
	"tsc",
	"eslint",
	"biome",
	"prettier",
	"ruff",
	"mypy",
	"make",
	"cmake",
	"swift",
	"node",
	"tsx",
	"deno",
]);

const DANGEROUS_RUNNER_SUBCOMMANDS = new Set([
	"publish",
	"unpublish",
	"deploy",
	"release",
	"login",
	"logout",
	"token",
	"adduser",
	"whoami",
]);

/** True iff a single shell segment (no &&/||/; chaining) is a safe local dev command. */
function isSafeLocalDevSegment(segment: string): boolean {
	const trimmed = segment.trim();
	if (!trimmed) return true;
	if (isReadOnlyBashCommand(trimmed) || isFilesystemEditBashAllowed(trimmed)) return true;

	// Strip leading VAR=val env assignments
	const tokens = trimmed.split(/\s+/);
	let i = 0;
	while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
	const cmd = tokens[i];
	if (!cmd) return false;
	const base = posix.basename(cmd);
	const args = tokens.slice(i + 1);

	if (base === "cd") return true;
	if (base === "git") {
		// Skip -C <dir> / -c k=v flags before subcommand
		let j = 0;
		while (j < args.length) {
			const a = args[j]!;
			if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") {
				j += 2;
				continue;
			}
			if (a.startsWith("-")) {
				j += 1;
				continue;
			}
			break;
		}
		const sub = args[j];
		if (!sub || !LOCAL_GIT_SUBCOMMANDS.has(sub)) return false;
		if (sub === "checkout" && args.includes("--force")) return false;
		if (sub === "branch" && args.includes("-D")) return false;
		return true;
	}
	if (LOCAL_DEV_RUNNERS.has(base)) {
		for (const a of args) {
			const low = a.toLowerCase();
			if (DANGEROUS_RUNNER_SUBCOMMANDS.has(low)) return false;
		}
		return true;
	}
	return false;
}

function classifyBashInAutoMode(command: string): AutoModeDecision {
	const trimmed = command.trim();
	if (!trimmed) return { risk: "risky", reason: "empty bash command" };

	if (isExternalWriteBash(trimmed)) {
		return { risk: "risky", reason: "external network write or remote push" };
	}
	// Command substitution, backticks, heredocs, or piping to a shell stay gated
	if (
		trimmed.includes("$(") ||
		trimmed.includes("`") ||
		trimmed.includes("<<") ||
		/\|\s*(?:ba|z|da)?sh\b/.test(trimmed)
	) {
		return { risk: "risky", reason: "shell substitution or piped shell execution" };
	}
	// Explicit destructive / privilege / network / deploy keywords
	if (
		/\b(?:sudo|su|chmod|chown|mkfs|dd|launchctl|killall|shutdown|reboot|curl|wget|ssh|scp|rsync|nc|ncat|telnet|wrangler\s+deploy|fly\s+deploy|vercel\s+--prod)\b/i.test(
			trimmed,
		) ||
		/\brm\s+[^\n]*-[a-zA-Z]*[rf]/i.test(trimmed) ||
		/\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-zA-Z]*f)\b/i.test(trimmed)
	) {
		return { risk: "risky", reason: "destructive, privileged, or outward bash command" };
	}

	if (isReadOnlyBashCommand(trimmed)) {
		return { risk: "safe", reason: "read-only bash" };
	}
	if (isFilesystemEditBashAllowed(trimmed)) {
		return { risk: "safe", reason: "safe filesystem edit bash" };
	}

	// Allow chained local dev commands when every segment is safe
	const segments = trimmed.split(/\s*(?:&&|\|\||;|\|)\s*/);
	if (segments.length > 0 && segments.every(isSafeLocalDevSegment)) {
		return { risk: "safe", reason: "local dev/test/git command" };
	}

	return { risk: "risky", reason: "unclassified bash command" };
}

/**
 * classifyAutoModeDecision — Guarded Autonomy deterministic risk classifier.
 *
 * SAFE:
 *   - In-workspace file edits (literal + canonical target inside cwd, non-secret).
 *   - Safe local dev/test/build/lint/git/fs Bash commands (no push/deploy/rm -rf/sudo/net).
 *   - Workspace-scoped orchestration tools (Agent/Workflow/Zeus/Fleet/Nest/TodoWrite/etc.).
 *
 * RISKY (falls through to human `ask`):
 *   - Out-of-cwd writes, symlink escapes, secret/credential files (.env, .ssh, *.key/*.pem).
 *   - External writes, git push, deploy/publish, rm -rf, sudo, curl/wget, shell substitutions.
 *   - Third-party MCP tools (unless explicitly allowlisted) and unknown mutating tools.
 */
export function classifyAutoModeDecision(p: AutoModeClassifierInput): AutoModeDecision {
	if (p.fileType === "edit" && p.filePath) {
		const absLiteral = toAbs(p.filePath, p.cwd);
		const target = p.realTarget ?? absLiteral;
		if (isSensitivePath(absLiteral) || isSensitivePath(target)) {
			return { risk: "risky", reason: "sensitive credential or secret file" };
		}
		const inside =
			p.realTarget !== undefined
				? isInsideCwd(p.realTarget, p.realCwd)
				: isInsideCwd(absLiteral, p.cwd);
		if (inside) {
			return { risk: "safe", reason: "in-workspace file edit" };
		}
		return { risk: "risky", reason: "file edit outside workspace" };
	}

	if (p.toolName === "Bash" && p.command) {
		return classifyBashInAutoMode(p.command);
	}

	if (SAFE_ORCHESTRATION_TOOLS.has(p.toolName)) {
		return { risk: "safe", reason: "workspace orchestration tool" };
	}

	return { risk: "risky", reason: `unverified tool '${p.toolName}'` };
}

export function classifyAutoModeRisk(p: AutoModeClassifierInput): AutoRisk {
	return classifyAutoModeDecision(p).risk;
}
