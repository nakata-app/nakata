// Conservative shell classification shared by permission decision modes.
import { splitCommand } from "./shell-rules.ts";

// Git, env, awk, sed, and man are excluded from the read-only allowlist.
// Their options, helpers, or programs can execute code or write files.
const READ_ONLY_BASH_CMDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"ls",
	"ll",
	"dir",
	"pwd",
	"echo",
	"printf",
	"grep",
	"rg",
	"find",
	"wc",
	"stat",
	"file",
	"type",
	"which",
	"whereis",
	"diff",
	"printenv",
	"set",
	"ps",
	"top",
	"df",
	"du",
	"uname",
	"hostname",
	"id",
	"whoami",
	"date",
	"uptime",
	"history",
	"help",
]);
const ACCEPT_EDITS_BASH_CMDS = new Set([
	"mkdir",
	"touch",
	"rm",
	"rmdir",
	"mv",
	"cp",
]);
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;
const FIND_DANGEROUS =
	/^-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint(?:0|f)?|fls)\b/;
const RG_DANGEROUS = /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/;
const PAGER_LOG_LONG = /^--(?:log-file|LOG-FILE)(?:=|$)/;
const PAGER_LOG_SHORT = /^-[a-zA-Z]*[oO]/;
const HISTORY_MUTATION = /^-[a-zA-Z]*[wacdnrs]/;
const HOSTNAME_READ_ONLY =
	/^(?:-[sfiIdAa]+|--(?:short|fqdn|domain|ip-address|all-ip-addresses|all-fqdns|alias|help|version))$/;

function hasShellMeta(command: string): boolean {
	return (
		CONTROL_CHARACTERS.test(command) ||
		/[<>|&;`]/.test(command) ||
		command.includes("$(") ||
		command.includes("$'")
	);
}

interface ShellWord {
	text: string;
	dynamic: boolean;
}

/** Read one simple command's words without executing or guessing expansions. */
function tokenizeSubcommand(sub: string): ShellWord[] | null {
	if (CONTROL_CHARACTERS.test(sub)) return null;
	const words: ShellWord[] = [];
	let text = "";
	let quote: "'" | '"' | undefined;
	let started = false;
	let dynamic = false;

	const push = () => {
		if (started) words.push({ text, dynamic });
		text = "";
		dynamic = false;
		started = false;
	};

	for (let i = 0; i < sub.length; i++) {
		const ch = sub[i]!;
		if (quote === "'") {
			if (ch === quote) quote = undefined;
			else text += ch;
			continue;
		}
		if (ch === "\\") {
			const next = sub[i + 1];
			if (next === undefined) return null;
			// In double quotes a backslash before an ordinary character survives.
			if (!quote || '$"\\`'.includes(next)) {
				text += next;
				i++;
			} else {
				text += ch;
			}
			started = true;
			continue;
		}
		if (quote === '"') {
			if (ch === quote) quote = undefined;
			else {
				text += ch;
				dynamic ||= ch === "$" || ch === "`";
			}
			continue;
		}
		if (ch === " ") {
			push();
			continue;
		}
		if (ch === "#" && !started) break;
		if (ch === "$" && (sub[i + 1] === "'" || sub[i + 1] === '"')) return null;
		if (ch === "'" || ch === '"') quote = ch;
		else {
			text += ch;
			dynamic ||= "$`*?[]{}()~".includes(ch);
		}
		started = true;
	}

	if (quote) return null;
	push();
	return words;
}

function dateIsReadOnly(args: string[]): boolean {
	let sawFormat = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg.startsWith("+") && !sawFormat) {
			sawFormat = true;
		} else if (
			/^(?:-[ujnR]+|-I(?:date|hours|minutes|seconds|ns)?|--utc|--universal|--help|--version)$/.test(
				arg,
			)
		) {
			continue;
		} else if (/^(?:-r|--date|--reference)$/.test(arg)) {
			if (++i >= args.length) return false;
		} else if (!/^(?:-r.+|--(?:date|reference)=.+)$/.test(arg)) {
			// BSD date can also set the clock with a bare numeric operand.
			return false;
		}
	}
	return true;
}

/** undefined means this command has no special argument restrictions here. */
function guardedReadOnly(
	base: string,
	words: ShellWord[],
): boolean | undefined {
	const args = words.map(({ text }) => text);
	let allowed: boolean;
	switch (base) {
		case "find":
			allowed = !args.some((arg) => FIND_DANGEROUS.test(arg));
			break;
		case "rg":
			allowed = !args.some((arg) => RG_DANGEROUS.test(arg));
			break;
		case "less":
		case "more":
			allowed = !args.some(
				(arg) => PAGER_LOG_LONG.test(arg) || PAGER_LOG_SHORT.test(arg),
			);
			break;
		case "history":
			allowed = !args.some((arg) => HISTORY_MUTATION.test(arg));
			break;
		case "date":
			allowed = dateIsReadOnly(args);
			break;
		case "hostname":
			allowed = args.every((arg) => HOSTNAME_READ_ONLY.test(arg));
			break;
		case "set":
			return args.length === 0;
		default:
			return undefined;
	}
	return allowed && !words.some(({ dynamic }) => dynamic);
}

function simpleCommand(command: string): ShellWord[] | null {
	return hasShellMeta(command) ? null : tokenizeSubcommand(command);
}

function wordsAreReadOnly(words: ShellWord[]): boolean {
	const [head, ...args] = words;
	if (!head || head.dynamic || !READ_ONLY_BASH_CMDS.has(head.text))
		return false;
	if (head.text === "top") return args[0]?.text === "-";
	return guardedReadOnly(head.text, args) ?? true;
}

export function isReadOnlyBashCommand(command: string): boolean {
	const words = simpleCommand(command);
	return words !== null && wordsAreReadOnly(words);
}

function afterSedField(
	script: string,
	from: number,
	delimiter: string,
): number {
	for (let i = from; i < script.length; i++) {
		if (script[i] === "\\") i++;
		else if (script[i] === delimiter) return i + 1;
	}
	return -1;
}

/** Allow elementary single commands and substitutions with safe flags only. */
function safeSedScript(script: string): boolean {
	if (CONTROL_CHARACTERS.test(script) || script.includes(";")) return false;
	const command = script
		.trim()
		.replace(/^(?:\d+|\$)(?: *, *(?:\d+|\$))? *!? */, "");
	if (!command) return script.trim() === "";
	if (/^[dDpPqQnN=l]$/.test(command)) return true;
	const delimiter = command[1];
	if (command[0] !== "s" || !delimiter || !"/#@%:_,~".includes(delimiter))
		return false;
	const replacement = afterSedField(command, 2, delimiter);
	if (replacement < 0) return false;
	const flags = afterSedField(command, replacement, delimiter);
	return flags >= 0 && /^[0-9gpIiMm ]*$/.test(command.slice(flags));
}

const SED_BACKUP_SUFFIX = /^[.a-zA-Z0-9_-]*$/;

function safeSedArguments(
	args: string[],
	bsdInPlace: boolean,
	allowInPlace: boolean,
): boolean {
	let sawScript = false;
	let unsafeBackup = false;
	let index = 0;
	for (; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--") {
			index++;
			break;
		}
		if (!arg.startsWith("-") || arg === "-") break;
		if (/^(?:-[nEr]+|--quiet|--silent|--regexp-extended)$/.test(arg)) continue;

		if (
			arg === "-e" ||
			arg === "--expression" ||
			/^-e.+/.test(arg) ||
			arg.startsWith("--expression=")
		) {
			const script =
				arg === "-e" || arg === "--expression"
					? args[++index]
					: arg.startsWith("--expression=")
						? arg.slice("--expression=".length)
						: arg.slice(2);
			if (script === undefined || !safeSedScript(script)) return false;
			sawScript = true;
			continue;
		}

		if (
			allowInPlace &&
			(arg.startsWith("-i") ||
				arg === "--in-place" ||
				arg.startsWith("--in-place="))
		) {
			const suffix =
				arg === "-i" && bsdInPlace
					? args[++index]
					: arg.startsWith("--in-place")
						? arg.slice("--in-place=".length)
						: arg.slice(2);
			if (suffix === undefined) return false;
			unsafeBackup ||= !SED_BACKUP_SUFFIX.test(suffix);
			continue;
		}
		return false;
	}

	if (!sawScript) {
		const script = args[index++];
		// BSD -i consumes the following word as its suffix. A common GNU form
		// leaves a filename beginning with 'f' in the BSD program position.
		// BSD rejects that unknown command before opening any input file.
		if (bsdInPlace && unsafeBackup && /^ *f/.test(script ?? "")) return true;
		if (script === undefined || !safeSedScript(script)) return false;
	}
	// GNU getopt can permute later options. Only literal operands follow here.
	return (
		!unsafeBackup &&
		args.slice(index).every((arg) => arg === "-" || !arg.startsWith("-"))
	);
}

function sedIsAllowed(words: ShellWord[], allowInPlace: boolean): boolean {
	if (words.some(({ dynamic }) => dynamic)) return false;
	const args = words.map(({ text }) => text);
	return (
		safeSedArguments(args, false, allowInPlace) &&
		safeSedArguments(args, true, allowInPlace)
	);
}

/** Shared accept-edits and auto-approval policy for simple commands. */
export function isFilesystemEditBashAllowed(command: string): boolean {
	const words = simpleCommand(command);
	if (!words) return false;
	const [head, ...args] = words;
	if (!head || head.dynamic) return false;
	if (head.text === "sed") return sedIsAllowed(args, true);
	return ACCEPT_EDITS_BASH_CMDS.has(head.text) || wordsAreReadOnly(words);
}

const HTTP_CLIENTS = new Set(["curl", "wget", "http", "https", "xh", "xhs"]);
const SAFE_METHODS = /^(?:GET|HEAD|OPTIONS)$/i;
const WRITE_METHODS = /^(?:POST|PUT|PATCH|DELETE)$/i;
const CURL_BODY_LONG =
	/^--(?:data(?:-[a-z]+)?|form(?:-string)?|upload-file|json|config)(?:=|$)/;
// These short flags consume a value and end the option bundle.
const CURL_SHORT_VALUE_OPTIONS = new Set("AbcCDeEHmoPQrtuUwxYyz");
const HTTP_CLIENT_HINT = /\b(?:curl|wget|http|https|xh|xhs)\b/;
const WGET_BODY_LONG = /^--(?:post-data|post-file|body-data|body-file)(?:=|$)/;
const HTTPIE_DATA_ITEM = /^[\w.[\]-]+(?:=@?|:=@?)/;

function stripWrapping(token: string): string {
	return token.replace(/^[\s"'`(]+|[\s"'`);]+$/g, "");
}

function methodArg(args: string[], index: number): string | undefined {
	const arg = args[index]!;
	const attached = /^(?:--request=|--method=|-X)(.+)$/.exec(arg);
	if (attached) return attached[1];
	if (arg === "-X" || arg === "--request" || arg === "--method")
		return args[index + 1];
	return undefined;
}

function clientWritesBody(client: string, args: string[]): boolean {
	let positional = 0;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const method = methodArg(args, i);
		if (method !== undefined && !SAFE_METHODS.test(method)) return true;
		if (client === "curl") {
			if (CURL_BODY_LONG.test(arg)) return true;
			if (arg.startsWith("-") && !arg.startsWith("--")) {
				for (let j = 1; j < arg.length; j++) {
					const flag = arg[j]!;
					if ("dFTK".includes(flag)) return true;
					if (flag === "X") {
						const method = arg.slice(j + 1) || args[i + 1];
						if (method === undefined || !SAFE_METHODS.test(method)) return true;
						break;
					}
					if (CURL_SHORT_VALUE_OPTIONS.has(flag)) {
						if (j === arg.length - 1) i++;
						break;
					}
				}
			}
		} else if (client === "wget") {
			if (WGET_BODY_LONG.test(arg)) return true;
		} else if (!arg.startsWith("-")) {
			positional++;
			if (positional === 1 && WRITE_METHODS.test(arg)) return true;
			if (HTTPIE_DATA_ITEM.test(arg)) return true;
		}
	}
	return false;
}

/**
 * Whether a Bash command touches the macOS privacy database (tccutil). Live
 * 2026-10-15: an agent ran `tccutil reset ScreenCapture` with no bundle id and
 * wiped every app's Screen Recording grant on the machine. Fails toward true:
 * tccutil anywhere in a subcommand (sudo, xargs, bash -c) counts.
 */
export function isPrivacyPolicyBash(command: string): boolean {
	return splitCommand(command).some((sub) =>
		sub
			.trim()
			.split(/\s+/)
			.map(stripWrapping)
			.some((token) => (token.split("/").pop() ?? token) === "tccutil"),
	);
}

/**
 * Whether a Bash command sends a request body or non-read HTTP method to a
 * remote host via a known HTTP client (curl/wget/httpie/xh). Fails toward true:
 * a client name anywhere in a subcommand (sudo, xargs, bash -c) counts.
 */
export function isExternalWriteBash(command: string): boolean {
	return containsExternalWrite(command, 0);
}

function containsExternalWrite(command: string, depth: number): boolean {
	if (depth > 8) return HTTP_CLIENT_HINT.test(command);
	return splitCommand(command).some((sub) => {
		const words = tokenizeSubcommand(sub);
		if (!words) return HTTP_CLIENT_HINT.test(sub);
		return words.some(({ text }, i) => {
			const base = text.split("/").pop() ?? text;
			if (HTTP_CLIENTS.has(base)) {
				const rest = words.slice(i + 1);
				const client = base === "https" || base === "xhs" ? "http" : base;
				const dynamicArgument = rest.some(({ text: arg, dynamic }) => {
					// A literal URL prefix survives pathname expansion and cannot
					// turn the result into an option. Substitutions remain unknown.
					return dynamic && (!/^https?:\/\//i.test(arg) || /[$`]/.test(arg));
				});
				return (
					dynamicArgument ||
					clientWritesBody(
						client,
						rest.map((word) => word.text),
					)
				);
			}
			if (base === "eval") {
				return containsExternalWrite(
					words
						.slice(i + 1)
						.map((word) => word.text)
						.join(" "),
					depth + 1,
				);
			}
			if (!TURN_AUTH_SHELL_BINS.has(base)) return false;
			const commandFlag = words.findIndex(
				({ text: arg }, index) =>
					index > i && /^(?:--command|-[A-Za-z]*c[A-Za-z]*)$/.test(arg),
			);
			const script = commandFlag < 0 ? undefined : words[commandFlag + 1]?.text;
			return script !== undefined && containsExternalWrite(script, depth + 1);
		});
	});
}

// ── Turn-authority inspection Bash check (QUESTION turns) ────────────────────
// Separate from isReadOnlyBashCommand (which governs default/plan auto-approval).
// QUESTION turns still need read-only diagnostic commands (wire discover, git
// status/log/diff/branch, gh view, curl GET, lsof, launchctl list, bun test)
// while blocking file/git/process mutations.

const TURN_AUTH_MUTATING_BINARIES = new Set([
	"rm", "rmdir", "unlink", "shred", "mv", "cp", "mkdir", "touch",
	"chmod", "chown", "chgrp", "ln", "mkfifo", "mknod", "dd", "truncate",
	"tee", "install", "rsync", "scp", "sftp", "kill", "pkill", "killall",
	"sudo", "su", "doas", "tccutil", "osascript", "pbcopy", "open",
	"xargs", "eval", "exec", "source", ".", "reboot", "shutdown", "halt",
	"patch", "apply",
]);

const TURN_AUTH_SHELL_BINS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh"]);

const TURN_AUTH_READONLY_GIT = new Set([
	"status", "log", "diff", "show", "branch", "rev-parse", "remote",
	"worktree", "ls-files", "ls-tree", "describe", "tag", "grep", "blame",
	"shortlog", "cat-file", "for-each-ref", "merge-base", "reflog", "config",
	"stash", "check-ignore", "ls-remote", "count-objects", "verify-commit",
	"verify-tag", "version", "help",
]);

const TURN_AUTH_READONLY_WIRE = new Set([
	"discover", "status", "whoami", "peers", "list", "check", "health", "help",
]);

const TURN_AUTH_READONLY_LAUNCHCTL = new Set(["list", "print", "help", "version"]);
const TURN_AUTH_READONLY_DEFAULTS = new Set(["read", "read-type", "domains", "find"]);
const TURN_AUTH_READONLY_DISKUTIL = new Set(["list", "info"]);

const TURN_AUTH_PKG_MUTATE = new Set([
	"install", "i", "add", "remove", "rm", "uninstall", "update", "upgrade",
	"publish", "link", "unlink", "init", "create", "patch", "exec", "dlx", "x",
]);

const TURN_AUTH_SAFE_RUN_SCRIPTS = new Set([
	"test", "typecheck", "lint", "check", "verify", "audit",
]);

function hasUnsafeTurnAuthShellSyntax(command: string): boolean {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (inDouble && ch === "\\" && i + 1 < command.length) {
			i++;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if (inSingle) continue;
		// Command substitution outside single quotes can smuggle arbitrary writes.
		if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return true;
		if (inDouble) continue;
		// Heredoc or process substitution `<(`.
		if (command.slice(i, i + 2) === "<<" || command.slice(i, i + 2) === "<(") return true;
		// Redirects: allow only fd dups (>&1, >&2, 2>&1, 1>&2) and >/dev/null.
		if (ch === ">") {
			const rest = command.slice(i + 1);
			if (/^\|/.test(rest)) return true;
			const afterOp = rest.startsWith(">") ? rest.slice(1) : rest;
			if (/^&[12](?:$|\s|;|&&|\|\||\|)/.test(afterOp)) {
				i += rest.startsWith(">") ? 3 : 2;
				continue;
			}
			if (/^\s*\/dev\/null(?:$|\s|;|&&|\|\||\|)/.test(afterOp)) {
				continue;
			}
			return true;
		}
	}
	return false;
}

function isInspectionSubcommand(sub: string): boolean {
	if (isReadOnlyBashCommand(sub)) return true;
	const words = tokenizeSubcommand(sub);
	if (!words) return false;
	let tokens = words.map(({ text }) => text);
	// Strip leading VAR=val assignments and harmless timing/nice wrappers.
	while (tokens.length > 0) {
		const head = tokens[0]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
			tokens = tokens.slice(1);
			continue;
		}
		const base = (head.split("/").pop() ?? head).toLowerCase();
		if (base === "time" || base === "nohup") {
			tokens = tokens.slice(1);
			if (tokens[0] === "--") tokens = tokens.slice(1);
			continue;
		}
		if (base === "nice") {
			tokens = tokens.slice(1);
			if (tokens[0] === "-n" && tokens.length >= 2) tokens = tokens.slice(2);
			else if (/^-\d+$/.test(tokens[0] ?? "")) tokens = tokens.slice(1);
			if (tokens[0] === "--") tokens = tokens.slice(1);
			continue;
		}
		break;
	}
	if (tokens.length === 0) return false;
	if (words[words.length - tokens.length]?.dynamic) return false;
	const rawCmd = tokens[0]!;
	const base = (rawCmd.split("/").pop() ?? rawCmd).toLowerCase();
	const args = tokens.slice(1);
	const argWords = words.slice(words.length - args.length);

	if (TURN_AUTH_MUTATING_BINARIES.has(base)) return false;
	if (base === "env") return args.length === 0;
	if (TURN_AUTH_SHELL_BINS.has(base)) return false;

	const guarded = guardedReadOnly(base, argWords);
	if (guarded !== undefined) return guarded;
	if (base === "sed") return sedIsAllowed(argWords, false);
	if (base === "perl") {
		return !args.some((a) => /^-[A-Za-z]*i/.test(a) || a === "-e" || a === "-E");
	}
	if (base === "awk" || base === "gawk") {
		return !/\b(?:system|getline)\b|[>|]/.test(sub);
	}

	if (base === "curl" || base === "wget") {
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "--remote-name" || a === "--remote-name-all" || /^-[A-Za-z]*O/.test(a)) return false;
			if (a === "--output") {
				const target = args[i + 1];
				if (target !== "/dev/null" && target !== "-") return false;
			}
			if (a.startsWith("--output=") && a !== "--output=/dev/null" && a !== "--output=-") return false;
			const shortOut = /^-[A-Za-z]*o(.*)$/.exec(a);
			if (shortOut) {
				const target = shortOut[1] || args[i + 1];
				if (target !== "/dev/null" && target !== "-") return false;
			}
		}
		return true;
	}

	if (base === "git") {
		let subcmd: string | undefined;
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "-c" || a === "--exec-path" || a.startsWith("--exec-path=")) return false;
			if (a === "-C" || a === "--git-dir" || a === "--work-tree") { i++; continue; }
			if (a === "--version" || a === "--help") return true;
			if (a.startsWith("-")) continue;
			subcmd = a.toLowerCase();
			const rest = args.slice(i + 1);
			if (!TURN_AUTH_READONLY_GIT.has(subcmd)) return false;
			if (subcmd === "branch") {
				return !rest.some((r) => /^-[dDmMcC]$/.test(r) || r === "--delete" || r === "--move" || r === "--copy");
			}
			if (subcmd === "tag") {
				return rest.length === 0 || rest.some((r) => r === "-l" || r === "--list" || r === "-v" || r === "--verify");
			}
			if (subcmd === "remote") {
				return !rest.some((r) => /^(add|remove|rm|set-url|rename|prune|update)$/.test(r));
			}
			if (subcmd === "worktree") return (rest[0] ?? "").toLowerCase() === "list";
			if (subcmd === "stash") return /^(list|show)$/.test((rest[0] ?? "").toLowerCase());
			if (subcmd === "config") {
				return rest.some((r) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(r));
			}
			if (subcmd === "reflog") {
				return !rest.some((r) => /^(expire|delete)$/.test(r));
			}
			return true;
		}
		return false;
	}

	if (base === "wire") {
		const first = (args.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
		if (!first) return args.includes("--help") || args.includes("--version");
		return TURN_AUTH_READONLY_WIRE.has(first);
	}

	if (base === "launchctl") {
		const first = (args[0] ?? "").toLowerCase();
		return TURN_AUTH_READONLY_LAUNCHCTL.has(first);
	}
	if (base === "defaults") {
		const first = (args[0] ?? "").toLowerCase();
		return TURN_AUTH_READONLY_DEFAULTS.has(first);
	}
	if (base === "diskutil") {
		const first = (args[0] ?? "").toLowerCase();
		return TURN_AUTH_READONLY_DISKUTIL.has(first);
	}
	if (base === "scutil") {
		return !args.some((a) => a.startsWith("--set"));
	}

	if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bun") {
		if (args.includes("-e") || args.includes("--eval")) return false;
		const first = (args[0] ?? "").toLowerCase();
		if (!first) return false;
		if (first === "--version" || first === "-v" || first === "--help" || first === "-h") return true;
		if (TURN_AUTH_PKG_MUTATE.has(first)) return false;
		if (first === "run") {
			const script = (args[1] ?? "").toLowerCase();
			return TURN_AUTH_SAFE_RUN_SCRIPTS.has(script);
		}
		return /^(test|ls|list|outdated|why|info|view|pm|audit|check)$/.test(first);
	}

	if (base === "pip" || base === "pip3" || base === "uv" || base === "cargo" || base === "brew") {
		const first = (args.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
		if (!first) return args.includes("--version") || args.includes("-V") || args.includes("--help");
		return !TURN_AUTH_PKG_MUTATE.has(first) && !/^(reinstall|tap|untap|clean|prune)$/.test(first);
	}

	if (base === "gh") {
		if (args.some((a) => /^(create|edit|delete|close|reopen|merge|comment|review|approve|ready|assign|label|push|release|sync)$/.test(a))) {
			return false;
		}
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input") return false;
			if ((a === "-X" || a === "--method") && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? "")) return false;
			if (/^(?:-X|--method=)(POST|PUT|PATCH|DELETE)$/i.test(a)) return false;
		}
		return true;
	}

	if (base === "xurl" || base === "bird") {
		if (args.some((a) => /^(post|tweet|reply|dm|delete|follow|unfollow|like|unlike|retweet|block|mute)$/.test(a.toLowerCase()))) {
			return false;
		}
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "-d" || a === "--data" || a.startsWith("--data=")) return false;
			if ((a === "-X" || a === "--method") && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? "")) return false;
			if (/^(?:-X|--method=)(POST|PUT|PATCH|DELETE)$/i.test(a)) return false;
		}
		return true;
	}

	if (base === "python" || base === "python3" || base === "node" || base === "ruby") {
		if (args.includes("--version") || args.includes("-V") || args.includes("-v")) return true;
		if (base.startsWith("python") && args[0] === "-m") {
			return /^(json\.tool|py_compile|unittest|pytest)$/.test(args[1] ?? "");
		}
		return false;
	}

	if (base === "sqlite3") {
		return args.includes("-readonly") || /\b(?:SELECT|PRAGMA|EXPLAIN)\b|^\.(?:schema|tables)\b/i.test(args.join(" "));
	}

	return true;
}

/**
 * Whether a Bash command is a non-mutating inspection/diagnostic command
 * allowed on QUESTION turns under the turn-authority gate. Does NOT affect
 * default/plan mode auto-approval (which continues to use isReadOnlyBashCommand).
 */
export function isInspectionBashForTurnAuthority(command: string): boolean {
	if (!command.trim() || command.includes("$\'")) return false;
	if (isPrivacyPolicyBash(command) || isExternalWriteBash(command)) return false;
	if (hasUnsafeTurnAuthShellSyntax(command)) return false;
	const subs = splitCommand(command);
	return subs.length > 0 && subs.every(isInspectionSubcommand);
}
