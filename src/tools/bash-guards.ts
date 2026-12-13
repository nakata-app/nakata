// Pre-execution guards for the Bash tool:
//   • auto-background scheduling for long waits / builds / Docker runs
//   • singleton deploy conflict detection
//   • unbounded recursive grep prevention on massive home/state trees
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ── Auto-background scheduling ─────────────────────────────────────────────

const AUTO_BACKGROUND_WAIT_SECONDS = 30;

const OBSERVATION_COMMANDS = new Set([
	"cat", "head", "tail", "ls", "ll", "dir", "pwd", "echo", "printf",
	"grep", "rg", "wc", "stat", "file", "type", "which", "whereis", "diff",
	"printenv", "ps", "pgrep", "df", "du", "uname", "hostname", "id",
	"whoami", "date", "uptime", "test", "[", "true", "false",
]);

const BACKGROUND_PIPE_FILTERS = new Set(["tail", "head", "grep", "rg", "wc"]);

function isAutoBackgroundDisabled(): boolean {
	return (process.env.SVELKA_AUTO_BACKGROUND_WAITS ?? "").toLowerCase() === "off";
}

function hasDisallowedShellSubsyntax(text: string): boolean {
	return !text || text.includes("$(") || text.includes("`") || text.includes("\n") || text.includes("\r");
}

/**
 * Long "sleep; inspect status" commands are timers, not foreground work.
 * Auto-detach only a deliberately narrow read-only observation grammar so a
 * delayed mutation (sleep; rm/deploy/...) can never escape into the background.
 * Explicit run_in_background:false remains an opt-out at the call site.
 */
export function shouldAutoBackgroundWait(command: string): boolean {
	if (isAutoBackgroundDisabled()) return false;
	const trimmed = command.trim();
	// Bare `sleep N` — does literally nothing, always safe to detach.
	const bareSleep = /^sleep\s+(\d+(?:\.\d+)?)([smh]?)$/s.exec(trimmed);
	if (bareSleep) {
		const amount = Number(bareSleep[1]);
		const multiplier = bareSleep[2] === "h" ? 3600 : bareSleep[2] === "m" ? 60 : 1;
		return Number.isFinite(amount) && amount * multiplier >= AUTO_BACKGROUND_WAIT_SECONDS;
	}
	const match = /^sleep\s+(\d+(?:\.\d+)?)([smh]?)\s*(?:;|&&)\s*(.+)$/s.exec(trimmed);
	if (!match) return false;
	const amount = Number(match[1]);
	const multiplier = match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1;
	if (!Number.isFinite(amount) || amount * multiplier < AUTO_BACKGROUND_WAIT_SECONDS) return false;

	let rest = match[3] ?? "";
	if (hasDisallowedShellSubsyntax(rest)) return false;
	// Permit output suppression only to /dev/null; any other redirect stays unsafe.
	rest = rest.replace(/\s+2>&1\b/g, "").replace(/\s+\d*>\s*\/dev\/null\b/g, "");
	const parts = rest.split(/\s*(?:&&|\|\||;|\|)\s*/).map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) return false;
	return parts.every((part) => {
		if (/[><&;|]/.test(part)) return false;
		const base = part.replace(/^!\s*/, "").split(/\s+/, 1)[0] ?? "";
		return OBSERVATION_COMMANDS.has(base);
	});
}

/**
 * Recognize a deliberately small set of long build/test and Docker operations
 * that commonly own a turn for tens of seconds while the agent can do useful
 * independent work meanwhile.
 */
export function shouldAutoBackgroundLongOperation(command: string): boolean {
	if (isAutoBackgroundDisabled()) return false;
	let rest = command.trim();
	const cdPrefix = /^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*&&\s*/.exec(rest);
	if (cdPrefix) rest = rest.slice(cdPrefix[0].length).trim();

	// A loop is a job by nature: it owns the turn for as long as its list lasts and
	// the agent polls it. Its body may hold pipes, `$(...)` or newlines, which the
	// narrow grammar below cannot parse.
	if (/^(?:for|while|until)\s/.test(rest)) return true;
	if (hasDisallowedShellSubsyntax(rest)) return false;

	// Any remaining shell sequencing is outside the auto-detach grammar. Pipes
	// are handled below; fd merging is harmless and removed before parsing.
	rest = rest.replace(/\s+2>&1\b/g, "");
	if (/[;]|&&|\|\|/.test(rest)) return false;
	const parts = rest.split(/\s*\|\s*/).map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) return false;

	const primary = parts[0];
	if (/[><]/.test(primary)) return false;
	const longDocker =
		/^docker\s+(?:(?:image\s+)?pull|(?:image\s+)?build|buildx\s+build|compose\s+(?:pull|build|up))(?:\s|$)/.test(
			primary,
		);
	// Known blocking build/test commands are jobs, not chat input handlers.
	// No post-build chained commands are auto-detached (see guard above).
	const longBuild =
		/^(?:npm|pnpm|bun)\s+run\s+(?:build|verify|test)(?:\s|$)/.test(primary) ||
		/^yarn\s+(?:build|test)(?:\s|$)/.test(primary) ||
		/^cargo\s+(?:build|test)(?:\s|$)/.test(primary) ||
		/^bash\s+scripts\/build-nakata\.sh(?:\s|$)/.test(primary);
	// Sonji/Chatterbox synthesis is CPU-heavy and routinely takes minutes.
	const sonjiGenerator =
		/(?:^|\s)(?:python(?:3(?:\.\d+)?)?|[^\s]+\/python)\s+[^;&|]*(?:generate_sonji_(?:laugh|emotions|fixed)\.py)(?:\s|$)/.test(
			primary,
		);
	if (!longDocker && !longBuild && !sonjiGenerator) return false;

	return parts.slice(1).every((part) => {
		if (/[><&;|]/.test(part)) return false;
		const base = part.split(/\s+/, 1)[0] ?? "";
		return BACKGROUND_PIPE_FILTERS.has(base);
	});
}

// ── Singleton commands ─────────────────────────────────────────────────────

const SINGLETON_DEFAULT = "wrangler deploy";

export function singletonPatterns(): string[] {
	const raw = process.env.BASH_SINGLETON_PATTERNS ?? SINGLETON_DEFAULT;
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

export function singletonExempt(command: string): boolean {
	if (process.env.ALLOW_CONCURRENT_DEPLOY === "1") return true;
	return /(^|\s)(--dry-run|--help|-h)(\s|$)/.test(command);
}

export interface SingletonConflict {
	pattern: string;
	pids: string[];
}

const execFileAsync = promisify(execFile);

export async function singletonConflict(
	command: string,
): Promise<SingletonConflict | null> {
	const hit = singletonPatterns().find((p) => command.includes(p));
	if (!hit) return null;
	if (singletonExempt(command)) return null;
	try {
		// pgrep -af matches the pattern against full command lines. Drop our own
		// pid defensively in case a wrapper's argv includes the pattern.
		const { stdout } = await execFileAsync("pgrep", ["-af", hit]);
		const pids = stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => line.split(/\s+/, 1)[0] ?? "")
			.filter((pid) => pid !== "" && pid !== String(process.pid));
		if (pids.length === 0) return null;
		return { pattern: hit, pids };
	} catch {
		// pgrep missing (non-unix) or no match (exit 1): no conflict.
		return null;
	}
}

// ── Unbounded recursive grep guard ─────────────────────────────────────────

const UNBOUNDED_GREP_SUBROOTS = new Set([
	".nakata",
	".svelka",
	".claude",
	"Library",
	"Projects",
]);

function stripOuterQuotes(tok: string): string {
	if (
		(tok.startsWith('"') && tok.endsWith('"')) ||
		(tok.startsWith("'") && tok.endsWith("'"))
	) {
		return tok.slice(1, -1);
	}
	return tok;
}

function splitShellTokens(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (quote) {
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			cur += ch + segment[++i];
			continue;
		}
		if (/\s/.test(ch)) {
			if (cur) {
				tokens.push(cur);
				cur = "";
			}
			continue;
		}
		cur += ch;
	}
	if (cur) tokens.push(cur);
	return tokens;
}

function isUnboundedGrepTarget(rawToken: string, homeDir: string): boolean {
	const unquoted = stripOuterQuotes(rawToken).replace(/\/+$/, "") || "/";
	if (
		unquoted === "/" ||
		unquoted === "/*" ||
		unquoted === "/Volumes" ||
		unquoted === "/Users"
	) {
		return true;
	}
	const normHome = homeDir.replace(/\/+$/, "");
	let relFromHome: string | null = null;
	if (unquoted === "~" || unquoted === "$HOME" || unquoted === "${HOME}") {
		return true;
	}
	if (unquoted.startsWith("~/")) relFromHome = unquoted.slice(2);
	else if (unquoted.startsWith("$HOME/")) relFromHome = unquoted.slice(6);
	else if (unquoted.startsWith("${HOME}/")) relFromHome = unquoted.slice(8);
	else if (normHome && unquoted === normHome) return true;
	else if (normHome && unquoted.startsWith(`${normHome}/`)) {
		relFromHome = unquoted.slice(normHome.length + 1);
	} else {
		const absHome = /^\/(?:Users|home)\/[^/]+(?:\/(.+))?$/.exec(unquoted);
		if (absHome) {
			if (!absHome[1]) return true;
			relFromHome = absHome[1];
		}
	}
	if (relFromHome === null) return false;
	// Whole-home or top-level heavy root (including bare `/*` glob expansion
	// like `~/.nakata/*`), while narrowed subdirs stay allowed.
	const normalizedRel = relFromHome.endsWith("/*")
		? relFromHome.slice(0, -2)
		: relFromHome;
	if (normalizedRel === "*" || normalizedRel === "") return true;
	return UNBOUNDED_GREP_SUBROOTS.has(normalizedRel);
}

export interface UnboundedGrepViolation {
	target: string;
}

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			cur += ch + command[++i];
			continue;
		}
		const next = command[i + 1];
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "\n") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());
	return segments;
}

export function unboundedRecursiveGrepViolation(
	command: string,
	homeDir: string = process.env.HOME ?? "",
): UnboundedGrepViolation | null {
	if (process.env.ALLOW_UNBOUNDED_GREP === "1") return null;
	// Inspect each command segment independently (quote-aware so `grep -E "a|b"`
	// does not split on the regex alternation pipe inside quotes).
	const segments = splitShellSegments(command);
	for (const rawSeg of segments) {
		const tokens = splitShellTokens(rawSeg.trim());
		let idx = 0;
		while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
			if (tokens[idx] === "ALLOW_UNBOUNDED_GREP=1") return null;
			idx++;
		}
		const bin = tokens[idx];
		if (!bin) continue;
		const base = bin.includes("/") ? bin.slice(bin.lastIndexOf("/") + 1) : bin;
		if (base !== "grep" && base !== "egrep" && base !== "fgrep") continue;

		let recursive = false;
		let hasPrune = false;
		let hasExplicitPattern = false;
		let endOfFlags = false;
		const positionals: string[] = [];

		for (let i = idx + 1; i < tokens.length; i++) {
			const t = tokens[i]!;
			// Stop at redirections (e.g. `2>/dev/null`, `>out.txt`).
			if (/^(?:\d*>|<)/.test(t)) continue;
			if (!endOfFlags && t === "--") {
				endOfFlags = true;
				continue;
			}
			if (!endOfFlags && t.startsWith("--")) {
				if (t === "--recursive" || t === "--dereference-recursive") {
					recursive = true;
				} else if (
					t.startsWith("--exclude-dir") ||
					t.startsWith("--include")
				) {
					hasPrune = true;
					if (!t.includes("=")) i++;
				} else if (t === "--regexp" || t === "--file") {
					hasExplicitPattern = true;
					i++;
				} else if (t.startsWith("--regexp=") || t.startsWith("--file=")) {
					hasExplicitPattern = true;
				} else if (
					t === "--exclude" ||
					t === "--exclude-from" ||
					t === "--max-count" ||
					t === "--after-context" ||
					t === "--before-context" ||
					t === "--context" ||
					t === "--label" ||
					t === "--binary-files" ||
					t === "--devices" ||
					t === "--directories" ||
					t === "--color"
				) {
					i++;
				}
				continue;
			}
			if (!endOfFlags && t.startsWith("-") && t.length > 1) {
				const flags = t.slice(1);
				if (/[rR]/.test(flags)) recursive = true;
				if (/[ef]/.test(flags)) {
					hasExplicitPattern = true;
					// `-e pat` / `-f file` consumes the next token when the flag is last.
					if (/[ef]$/.test(flags)) i++;
				} else if (/[ABCmdD]$/.test(flags)) {
					i++;
				}
				continue;
			}
			positionals.push(t);
		}

		if (!recursive || hasPrune) continue;
		// First positional is the pattern unless `-e`/`-f` supplied it.
		const paths = hasExplicitPattern ? positionals : positionals.slice(1);
		for (const p of paths) {
			if (isUnboundedGrepTarget(p, homeDir)) {
				return { target: p };
			}
		}
	}
	return null;
}
