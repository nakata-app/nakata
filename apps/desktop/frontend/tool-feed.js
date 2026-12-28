import { currentLanguage, t } from "./i18n.js";
// Pure display helpers for the activity feed: turn raw tool_call/tool_result
// payloads into the compact human-readable lines the feed renders, and
// normalize engine errors into concise user-facing copy. No DOM, no I/O —
// testable.

/** Human-readable verb for a tool name (falls back to the raw name). */
export function toolVerb(name) {
	const verbs = {
		Read: "Read",
		Write: "Write",
		Edit: "Edit",
		MultiEdit: "Edit",
		NotebookEdit: "Edit",
		Bash: "Run",
		Shell: "Run",
		Search: "Search",
		Grep: "Search",
		Glob: "Search",
		ListDir: "List",
		Inspect: "Inspect",
		TodoWrite: "Update",
		ApplyPatch: "Apply",
	};
	if (!name) return "Tool";
	return verbs[name] ?? name;
}

/**
 * Compact target for a tool invocation: the file it touches, the command it
 * runs, the pattern it searches — or null when the tool carries no target.
 */
export function toolTarget(name, input) {
	if (!input || typeof input !== "object") return null;
	const path =
		input.filePath ?? input.file_path ?? input.notebook_path ?? input.path;
	if (typeof path === "string" && path.trim()) return path.trim();
	const command = input.command ?? input.cmd;
	if (typeof command === "string" && command.trim()) {
		// Whole command up to a readable width; a cut is marked, never silent.
		const flat = command.trim().replace(/\s+/g, " ");
		return flat.length > 56 ? `${flat.slice(0, 55).trimEnd()}…` : flat;
	}
	const pattern = input.pattern ?? input.query;
	if (typeof pattern === "string" && pattern.trim()) return pattern.trim();
	// Background jobs: name the job ("bg_0000"), web fetches: the host+path.
	const job = input.bash_id ?? input.shell_id;
	if (typeof job === "string" && job.trim()) return job.trim();
	if (typeof input.url === "string" && input.url.trim()) {
		const url = input.url.trim().replace(/^https?:\/\//, "");
		return url.length > 56 ? `${url.slice(0, 55)}…` : url;
	}
	return null;
}

const PAST_VERBS = {
	Read: "Read",
	Write: "Wrote",
	Edit: "Edited",
	MultiEdit: "Edited",
	NotebookEdit: "Edited",
	Bash: "Ran",
	Shell: "Ran",
	Search: "Searched",
	Grep: "Searched",
	Glob: "Searched",
	ListDir: "Listed",
	Inspect: "Inspected",
	TodoWrite: "Updated",
	ApplyPatch: "Applied",
	BashOutput: "Checked output of",
	KillBash: "Stopped",
	Monitor: "Watched",
	WebSearch: "Searched the web for",
	WebFetch: "Fetched",
};

/** Icon family for a run-chain step: search | file | edit | terminal | generic. */
export function stepIconKind(name) {
	if (name === "Search" || name === "Grep" || name === "Glob") return "search";
	if (name === "Read" || name === "ListDir" || name === "Inspect") return "file";
	if (
		name === "Edit" ||
		name === "MultiEdit" ||
		name === "NotebookEdit" ||
		name === "Write" ||
		name === "ApplyPatch" ||
		name === "TodoWrite"
	) {
		return "edit";
	}
	if (name === "Bash" || name === "Shell" || name === "BashOutput" || name === "KillBash" || name === "Monitor") return "terminal";
	if (name === "WebSearch") return "search";
	if (name === "WebFetch") return "web";
	if (name === "LS") return "file";
	return "generic";
}

// "Ran ls" in English; Turkish reads better as "Çalıştırdı: ls".
function verbed(verb, target) {
	if (currentLanguage() === "en") return target ? `${verb} ${target}` : verb;
	return target ? `${t(verb)}: ${target}` : t(verb);
}
function labeled(label, target) {
	return target ? `${t(label)}: ${target}` : t(label);
}

/**
 * One sentence for a step in the run chain shown inside the conversation:
 * in flight it reads as the live activity ("Searching src/app.js"), once
 * settled in the past tense ("Searched src/app.js"). The target is the same
 * compact target the feed uses; no target → just the verb.
 */
export function stepSentence(entry) {
	// ScheduleTask carries its meaning in `action` + `name`, not a path.
	if (entry.name === "ScheduleTask") {
		const action = entry.input?.action;
		const task = typeof entry.input?.name === "string" ? entry.input.name.replace(/^task-/, "") : "";
		const running = entry.status === "running";
		if (action === "list") return running ? "Listing scheduled tasks" : "Listed scheduled tasks";
		if (action === "cancel") return `${running ? "Cancelling" : "Cancelled"} scheduled task${task ? ` ${task}` : ""}`;
		return `${running ? "Scheduling" : "Scheduled"}${task ? ` ${task}` : " a task"}`;
	}
	// Cron jobs and in-session timers carry their meaning in fields, not a path.
	if (entry.name === "CronCreate" || entry.name === "CronDelete") {
		const label = typeof entry.input?.label === "string" ? entry.input.label.trim() : "";
		const running = entry.status === "running";
		if (entry.name === "CronCreate") return `${running ? "Installing" : "Installed"} cron job${label ? ` ${label}` : ""}`;
		return `${running ? "Removing" : "Removed"} cron job${label ? ` ${label}` : ""}`;
	}
	if (entry.name === "CronList") return entry.status === "running" ? "Listing cron jobs" : "Listed cron jobs";
	if (entry.name === "Schedule" || entry.name === "ScheduleWakeup") {
		const running = entry.status === "running";
		if (entry.name === "ScheduleWakeup") return running ? "Scheduling a wakeup" : "Scheduled a wakeup";
		const action = entry.input?.action;
		if (action === "cancel") return running ? "Cancelling a timer" : "Cancelled a timer";
		if (action === "list") return running ? "Listing timers" : "Listed timers";
		return running ? "Setting a timer" : "Set a timer";
	}
	const target = toolTarget(entry.name, entry.input);
	const said = typeof entry.result === "string" ? entry.result : "";
	// Cut off by Stop (no result yet, or the CLI's cancel sentinel), or killed
	// by its own timeout: neither "ran".
	if (entry.status === "stopped" || said.includes("Command was cancelled before completion")) {
		return labeled("Stopped", target);
	}
	if (/<error>Command timed out after/.test(said)) return labeled("Timed out", target);
	// Never ran: the user said no, or nobody could be asked.
	if (isDeniedResult(said)) return labeled("Denied", target);
	// Detached by the user ("Run in background"): it did not finish, it is
	// still running on its own.
	if (entry.status !== "running" && typeof entry.result === "string") {
		if (/^(Detached to background process|Long command auto-detached)/.test(entry.result)) {
			return labeled("Moved to background", target);
		}
		// The model started it in the background on purpose: it is running, not done.
		if (/^Started background process/.test(entry.result)) {
			return labeled("Started in background", target);
		}
	}
	// It ran and failed. A PostToolUse hook verdict is not a failure of the
	// call itself (the change landed), so it keeps its past-tense label.
	if (entry.status !== "running" && entry.isError && !/\[PostToolUse hook (blocked|halted)\]/.test(said)) {
		const exit = said.match(/^Exit code (\d+)/);
		if (exit) return target ? `${t("Failed (exit {n})", { n: exit[1] })}: ${target}` : t("Failed (exit {n})", { n: exit[1] });
		const what = t(toolVerb(entry.name));
		return target ? `${t("Failed")}: ${what} ${target}` : `${t("Failed")}: ${what}`;
	}
	const verb =
		entry.status === "running"
			? activityState(entry.name, entry.input)
			: (PAST_VERBS[entry.name] ?? toolVerb(entry.name));
	return verbed(verb, target);
}

/** One-line feed label: "Edit · src/main.ts" or "Run · bun test". */
export function toolLine(name, input) {
	const verb = toolVerb(name);
	const target = toolTarget(name, input);
	return target ? `${verb} · ${target}` : verb;
}

/**
 * Semantic activity state for a live tool invocation — the higher-signal
 * label the feed shows while work is in flight ("Reading", "Searching",
 * "Testing", "Building"). Unlike toolVerb, this reads Bash/Shell COMMAND
 * content so `bun test` reads as Testing and `tauri build` as Building,
 * not a generic "Run". Derived only from allowed tool/command events — never
 * from hidden reasoning. Falls back to "Running" for anything unrecognized.
 */
export function activityState(name, input) {
	const nameStates = {
		Read: "Reading",
		Grep: "Searching",
		Glob: "Searching",
		Search: "Searching",
		Edit: "Editing",
		MultiEdit: "Editing",
		NotebookEdit: "Editing",
		Write: "Editing",
		ApplyPatch: "Editing",
		ListDir: "Inspecting",
		Inspect: "Inspecting",
		BashOutput: "Checking output of",
		KillBash: "Stopping",
		Monitor: "Watching",
		WebSearch: "Searching the web for",
		WebFetch: "Fetching",
	};
	if (nameStates[name]) return nameStates[name];
	if (name === "Bash" || name === "Shell") {
		const command =
			input && typeof input === "object"
				? String(input.command ?? input.cmd ?? "")
				: "";
		return commandState(command);
	}
	return "Running";
}

/**
 * Classify a shell command line into a semantic state. Testing wins over
 * Building ("cargo test" is a test run, not a build), so it is checked first.
 */
function commandState(command) {
	const cmd = command.toLowerCase();
	if (!cmd.trim()) return "Running";
	// Test runners (and "<toolchain> test" subcommands) → Testing.
	if (
		/\b(vitest|jest|pytest|mocha|ava|playwright|bun\s+test)\b/.test(cmd) ||
		/\b(cargo|go|bun|npm|pnpm|yarn|npx|dotnet|mvn|gradle)\b.*\btest\b/.test(cmd)
	) {
		return "Testing";
	}
	// Build commands → Building.
	if (
		/\b(tauri\s+build|webpack|rollup|vite\s+build|esbuild|tsc\b(?!.*--noemit))/.test(
			cmd,
		) ||
		/\b(cargo|go|bun|npm|pnpm|yarn|make|dotnet|mvn|gradle)\b.*\bbuild\b/.test(cmd)
	) {
		return "Building";
	}
	return "Running";
}

/**
 * Line-count delta for an edit/write tool, derived purely from its input
 * (no disk read): added/removed lines. Handles Edit (old_string/new_string),
 * Write (content = all added), and MultiEdit (summed edits[]). Returns null
 * when the input carries no edit evidence, so the feed shows no delta rather
 * than a misleading "+0 −0".
 */
export function editDelta(input) {
	if (!input || typeof input !== "object") return null;
	const lineCount = (s) => {
		if (typeof s !== "string" || s.length === 0) return 0;
		return s.split("\n").length;
	};
	const diffOne = (oldStr, newStr) => ({
		added: lineCount(newStr),
		removed: lineCount(oldStr),
	});
	// MultiEdit: sum every edit in the batch.
	if (Array.isArray(input.edits) && input.edits.length) {
		let added = 0;
		let removed = 0;
		for (const e of input.edits) {
			const d = diffOne(
				e.old_string ?? e.oldString ?? "",
				e.new_string ?? e.newString ?? "",
			);
			added += d.added;
			removed += d.removed;
		}
		return { added, removed };
	}
	// Write: whole content is added (no prior lines removed).
	if (typeof input.content === "string" && input.content.length) {
		return { added: lineCount(input.content), removed: 0 };
	}
	// Edit: old_string → new_string.
	const oldStr = input.old_string ?? input.oldString;
	const newStr = input.new_string ?? input.newString;
	if (typeof oldStr === "string" || typeof newStr === "string") {
		return diffOne(oldStr ?? "", newStr ?? "");
	}
	return null;
}

/** Compact "+X −Y" label for an editDelta result ("" when null). */
editDelta.format = (delta) =>
	delta ? `+${delta.added} \u2212${delta.removed}` : "";

/** First line of a tool's output, trimmed for the compact feed row. */
export function firstLine(content) {
	if (typeof content !== "string") return "";
	const line = content.split("\n")[0].trim();
	return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/**
 * Compact result copy for a settled tool entry. Reads the raw output into a
 * short semantic summary: "file edited", "25 tests passed", "command failed",
 * "2 files read". Falls back to the output's first line, then a bare state.
 */
/**
 * Strip the engine's untrusted-content wrapper (input-guard.ts) and Read/List
 * line-number prefixes so a tool summary shows the actual result, not the
 * "[EXTERNAL UNTRUSTED CONTENT from tool:X …]" boilerplate that opens every
 * wrapped payload.
 */
function cleanToolOutput(output) {
	const noHead = output.replace(
		/^\[EXTERNAL UNTRUSTED CONTENT from [^\]]*\]\n\n/,
		"",
	);
	const noTail = noHead
		.replace(/\n\n\[END EXTERNAL UNTRUSTED CONTENT\]\s*$/, "")
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "");
	// "1\t# Scratch…" → "# Scratch…" (Read/ListDir print line-numbered output).
	return noTail.replace(/^\d+\t/, "");
}

export function toolResultSummary(entry) {
	if (!entry || entry.kind !== "tool") return "";
	if (entry.status === "running") return "…";
	if (entry.isError) {
		const line = firstLine(entry.result);
		return line ? `failed: ${line}` : "failed";
	}
	const output = typeof entry.result === "string" ? entry.result : "";
	const cleaned = cleanToolOutput(output);
	const line = firstLine(cleaned);
	if (!line) return entry.name ? `${toolVerb(entry.name).toLowerCase()} done` : "done";
	// Common, safely recognizable result shapes: "N tests passed", "N files
	// read" — keep the unit so the summary reads naturally.
	const counted = cleaned.match(
		/^\s*(\d+)\s+(tests?|files?)\s+(passed|read|written|edited)/i,
	);
	if (counted) {
		return `${counted[1]} ${counted[2].toLowerCase()} ${counted[3].toLowerCase()}`;
	}
	return line;
}

/**
 * Classify a run error by what fixes it. "credit"/"auth" mean the model's
 * provider account cannot serve requests: retrying the same model is futile,
 * switching models is the remedy.
 */
export function errorKind(text) {
	const raw = String(text ?? "");
	if (/\b402\b|insufficient[_\s]balance|payment required|insufficient[_\s]credits|\bquota\b|usage limit/i.test(raw)) return "credit";
	if (/\b401\b|unauthori[sz]ed|invalid api key|api key/i.test(raw)) return "auth";
	if (/max turns \(\d+\) exceeded|time limit \(\d+ms\) exceeded/i.test(raw)) return "limit";
	if (/overloaded|\b529\b|\b50[23]\b|service unavailable|bad gateway|rate.?limit|\b429\b/i.test(raw)) return "busy";
	return null;
}

/**
 * Normalize an engine/CLI error into concise user-facing copy. Raw internals
 * (stack traces, provider payload dumps) stay out of the main feed; the full
 * text remains available through the error message's expand surface.
 */
/** Error text the desktop records when the user pressed Stop. */
export const STOPPED_BY_USER = "Stopped by user.";

/** The heading above an error message: "STOPPED" only for a real Stop. */
export function errorLabel(text) {
	if (String(text ?? "").trim() === STOPPED_BY_USER) return t("STOPPED");
	const kind = errorKind(text);
	if (kind === "credit") return t("OUT OF CREDIT");
	if (kind === "auth") return t("SIGN-IN NEEDED");
	if (kind === "limit") return t("LIMIT REACHED");
	if (kind === "busy") return t("PROVIDER BUSY");
	return t("DIDN'T FINISH");
}

export function normalizeError(text) {
	const raw = String(text ?? "").trim();
	if (!raw) return t("The task failed without a message.");
	if (raw === STOPPED_BY_USER) return t("You stopped this run. Try again to start it over.");
	const lower = raw.toLowerCase();
	// A plan or quota limit is not a passing rate limit: waiting a moment does
	// not help, so show what the provider actually said (minus a leading 429).
	if (
		/\b(weekly|monthly|daily)\s+limit\b|usage limit|\bquota\b|insufficient[_\s]credits|\bcredits\b/i.test(raw)
	) {
		const said = raw.replace(/^\s*(?:http\s*)?429[:\s-]*/i, "").trim();
		return said.length > 240 ? `${said.slice(0, 237)}...` : said;
	}
	// Out of prepaid balance: waiting or retrying will not help until the
	// account is topped up, so say so and point at the model picker.
	if (/\b402\b|insufficient[_\s]balance|payment required/i.test(raw)) {
		return t("The provider account for this model is out of credit (402) — top it up, or pick another model in the composer.");
	}
	// Run budgets the user (or a bot) set: say what stopped it and how to go on.
	const turns = raw.match(/max turns \((\d+)\) exceeded/i);
	if (turns) {
		const n = Number(turns[1]);
		return `Stopped at the step limit (${n} ${n === 1 ? "turn" : "turns"}) — Try again to let it continue.`;
	}
	const timeLimit = raw.match(/time limit \((\d+)ms\) exceeded/i);
	if (timeLimit) {
		const secs = Math.round(Number(timeLimit[1]) / 1000);
		const span = secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs}s`;
		return `Stopped at the time limit (${span}) — Try again to let it continue.`;
	}
	if (/overloaded|\b529\b|\b50[23]\b|service unavailable|bad gateway/i.test(raw)) {
		return t("The provider is overloaded right now — try again in a moment.");
	}
	// --resume of a session that lives in another folder (another project, or
	// Chat vs Coding): the CLI cannot find it from here.
	if (/no session '[^']+' for this directory/i.test(raw)) {
		return t("This conversation belongs to another project or mode, so it can't continue here — start a new chat (or switch back).");
	}
	if (/context (window|length)|prompt is too long|maximum context|too many tokens/i.test(raw)) {
		return t("This conversation is too long for the model — start a new thread to continue.");
	}
	if (
		lower.includes("rate limit") ||
		lower.includes("rate_limit") ||
		lower.includes("429")
	) {
		return t("Rate limited — wait a moment and try again.");
	}
	if (
		lower.includes("unauthorized") ||
		lower.includes("401") ||
		lower.includes("invalid api key") ||
		lower.includes("api key")
	) {
		return t("Provider authentication failed — check your API key.");
	}
	if (
		lower.includes("network") ||
		lower.includes("econnrefused") ||
		lower.includes("etimedout") ||
		lower.includes("socket") ||
		lower.includes("fetch failed")
	) {
		return t("Network error — check your connection and try again.");
	}
	if (lower.includes("timeout") || lower.includes("timed out")) {
		return t("The provider took too long to respond — try again.");
	}
	// First sentence of the real message, capped — still informative, no dump.
	const firstSentence = raw.split(/\n/)[0].replace(/\s+/g, " ").trim();
	return firstSentence.length > 140
		? `${firstSentence.slice(0, 137)}…`
		: firstSentence;
}

/** The one-line live headline for a running tool ("Testing…", "Checking
 *  output of bg_0000…"). A verb that ends in a preposition never stands
 *  alone: it carries its target. */
export function liveHeadline(entry) {
	if (!entry) return t("Thinking…");
	const verb = activityState(entry.name, entry.input);
	if (/\b(of|for)$/.test(verb)) {
		const target = toolTarget(entry.name, entry.input);
		if (target) return `${verbed(verb, target.length > 40 ? `${target.slice(0, 39)}…` : target)}…`;
	}
	return `${t(verb)}…`;
}

/** A tool call the permission gate stopped before it ran. */
export function isDeniedResult(result) {
	const text = typeof result === "string" ? result : "";
	return /^User denied permission for '/.test(text) || /^Permission required for '.*' but no interactive approval/.test(text) || text === "Permission denied.";
}
