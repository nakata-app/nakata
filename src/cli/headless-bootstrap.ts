// Startup CLI bootstrap extracted from src/cli/headless.ts:
// prompt resolution, --help/--version fast exits, watchdog stand-down & DONE
// handoff teardown, --stop-auto-resume handling, pure-argv flag validation,
// and --best-of-n orchestration dispatch.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BotPolicy } from "../bots/scope.ts";
import { deleteAutoResume } from "../orchestration/auto-resume-scheduler.ts";
import { markCheckpoint } from "../orchestration/checkpoint.ts";
import { isTuiAlive } from "../orchestration/watchdog-heartbeat.ts";
import { isDevelopmentChild } from "../tools/development-boundary.ts";
import { removeWatchdogCronSync } from "../tui2/watchdog-cron.ts";
import {
	emitBestOfNResult,
	resolveBestOfN,
	runBestOfN,
} from "./best-of-n.ts";
import {
	hasFlag,
	resolveAppendSystemPrompt,
	resolveBotPolicy,
	resolveJsonSchema,
	resolveMaxMs,
	resolveMaxTurns,
	resolveModelArg,
	resolveOutputFormat,
	resolvePermissionFlags,
	stopAutoResumeTarget,
} from "./headless-options.ts";
import { CLI_HELP_TEXT } from "./help.ts";

export interface ResolvePromptOptions {
	argv?: readonly string[];
	stdinIsTTY?: boolean;
	readStdin?: () => string;
	writeStderr?: (chunk: string) => void;
	exit?: (code: number) => never;
}

/** Resolve the headless prompt from -p/--print or piped stdin; never blocks on TTY. */
export function resolvePrompt(opts: ResolvePromptOptions = {}): string {
	const args = opts.argv ?? process.argv.slice(2);
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const exit: (code: number) => never = opts.exit ?? ((code: number) => process.exit(code));
	const askViaStdin = args.includes("--ask-stdin");

	// Look for -p or --print followed by the prompt string.
	const flagIndex = args.findIndex((a) => a === "-p" || a === "--print");
	if (flagIndex !== -1) {
		const value = args[flagIndex + 1];
		// Under --ask-stdin the host owns stdin as the answer channel and always
		// passes the prompt right after -p, so a prompt that starts with "-" is
		// still the prompt (falling through would block on the open pipe).
		if (value && (!value.startsWith("-") || askViaStdin)) {
			return value;
		}
		// Flag present but no value after it, fall through to stdin.
	}
	if (askViaStdin) {
		writeStderr("error: --ask-stdin requires the prompt via -p <prompt>.\n");
		exit(2);
	}

	// No flag or empty value: read stdin synchronously (pipe / heredoc).
	// NEVER block on an interactive TTY: headless has no REPL — a bare `svelka`
	// or an unknown flag (`nakata --version` used to land here) would otherwise
	// hang forever waiting for input on an open terminal. TTY stdin counts as
	// "no prompt supplied".
	const isTTY = opts.stdinIsTTY ?? Boolean(process.stdin.isTTY);
	if (!isTTY) {
		try {
			const stdin = (
				opts.readStdin ? opts.readStdin() : readFileSync("/dev/stdin", "utf8")
			).trim();
			if (stdin) return stdin;
		} catch {
			// /dev/stdin unavailable (e.g. Windows). Ignore.
		}
	}

	writeStderr(
		"error: no prompt supplied.\n" +
			'  usage: nakata -p "your prompt"   (or pipe via stdin)\n' +
			"  run 'nakata --help' for all flags\n",
	);
	exit(1);
}

export async function writeStdoutAndDrain(text: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
	});
}

/** -v / --version: print the package version and exit 0. */
export function maybePrintVersionAndExit(
	opts: {
		argv?: readonly string[];
		writeStdout?: (chunk: string) => void;
		exit?: (code: number) => never;
	} = {},
): void {
	const args = opts.argv ?? process.argv.slice(2);
	if (!args.includes("--version") && !args.includes("-v")) return;
	const writeStdout = opts.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	let version = "unknown";
	try {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
			version?: string;
		};
		if (pkg.version) version = pkg.version;
	} catch {
		// Bundled binary without a co-located package.json: fall back to "unknown".
	}
	writeStdout(`nakata ${version}\n`);
	exit(0);
}

/** -h / --help: print usage for every flag to stdout and exit 0. */
export function maybePrintHelpAndExit(
	opts: {
		argv?: readonly string[];
		writeStdout?: (chunk: string) => void;
		exit?: (code: number) => never;
	} = {},
): void {
	const args = opts.argv ?? process.argv.slice(2);
	if (!args.includes("--help") && !args.includes("-h")) return;
	const writeStdout = opts.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	writeStdout(CLI_HELP_TEXT);
	exit(0);
}

export interface WatchdogGuardOptions {
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	checkTuiAlive?: (nowMs: number, maxAgeMs: number) => boolean;
	removeCron?: () => void;
	writeStderr?: (chunk: string) => void;
	exit?: (code: number) => never;
}

/**
 * Stand down a watchdog-spawned run when a healthy TUI already owns the session,
 * or tear down the watchdog cron when .svelka/loop-checkpoint.md says DONE.
 */
export function runWatchdogStartupGuards(opts: WatchdogGuardOptions = {}): void {
	const env = opts.env ?? process.env;
	if (env.SVELKA_WATCHDOG !== "1") return;
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	const checkAlive = opts.checkTuiAlive ?? isTuiAlive;
	const removeCron = opts.removeCron ?? removeWatchdogCronSync;
	const cwd = opts.cwd ?? process.cwd();

	if (checkAlive(Date.now(), 25 * 60_000)) {
		writeStderr("[watchdog] a live TUI owns the autonomous session; standing down.\n");
		exit(0);
	}
	let handoff: string | null = null;
	try {
		handoff = readFileSync(join(cwd, ".svelka", "loop-checkpoint.md"), "utf8");
	} catch {
		/* no handoff file — nothing to check */
	}
	if (handoff !== null && /(^|\n)\s*DONE\s*(\n|$)/.test(handoff)) {
		writeStderr("[watchdog] handoff says DONE; removing watchdog and exiting.\n");
		removeCron();
		exit(0);
	}
}

/** Handle `--stop-auto-resume <id>` immediately if requested. */
export function maybeHandleStopAutoResume(
	opts: {
		cwd?: string;
		writeStdout?: (chunk: string) => void;
		exit?: (code: number) => never;
	} = {},
): void {
	const stopTarget = stopAutoResumeTarget();
	if (!stopTarget) return;
	const cwd = opts.cwd ?? process.cwd();
	const writeStdout = opts.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	const deleted = deleteAutoResume(stopTarget);
	markCheckpoint(cwd, stopTarget, "stopped", {
		reason: deleted.ok ? "operator stopped auto-resume" : deleted.error,
		stopReason: { kind: "user_interrupt" },
	});
	writeStdout(
		deleted.ok
			? `Stopped auto-resume for ${stopTarget}.\n`
			: `Failed to stop auto-resume for ${stopTarget}: ${deleted.error}\n`,
	);
	exit(deleted.ok ? 0 : 1);
}

export interface HeadlessCliFlags {
	jsonSchema: ReturnType<typeof resolveJsonSchema>;
	outputFormat: ReturnType<typeof resolveOutputFormat>;
	askViaStdin: boolean;
	inputFormat: "stream-json" | null;
	maxTurnsOverride: number | undefined;
	maxMsOverride: number | undefined;
	appendSystemPrompt: string | null;
	modelOverride: string | null;
	permFlags: ReturnType<typeof resolvePermissionFlags>;
	botPolicy: BotPolicy | null;
	autoResumeEnabled: boolean;
	bestOfN: number | null;
	superAgentEnabled: boolean;
}

/**
 * Parse and validate all pure-argv flags upfront (before prompt resolution or
 * MCP startup) so incompatible combinations fail fast with exit code 2.
 */
export function parseAndValidateHeadlessFlags(
	opts: {
		argv?: readonly string[];
		writeStderr?: (chunk: string) => void;
		exit?: (code: number) => never;
	} = {},
): HeadlessCliFlags {
	const argv = opts.argv ?? process.argv;
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const exit: (code: number) => never = opts.exit ?? ((code: number) => process.exit(code));

	const jsonSchema = resolveJsonSchema();
	// --json-schema implies --output-format json: the schema is
	// meaningless without the single machine-readable result object.
	const outputFormat = jsonSchema ? "json" : resolveOutputFormat();
	const askViaStdin = hasFlag("--ask-stdin");
	const inputFormatIndex = argv.indexOf("--input-format");
	const rawInputFormat = inputFormatIndex < 0 ? null : (argv[inputFormatIndex + 1] ?? null);
	if (inputFormatIndex >= 0 && rawInputFormat !== "stream-json") {
		writeStderr("error: --input-format must be 'stream-json'.\n");
		exit(2);
	}
	const inputFormat: "stream-json" | null = rawInputFormat === "stream-json" ? "stream-json" : null;
	if (inputFormat && outputFormat !== "stream-json") {
		writeStderr("error: --input-format stream-json requires --output-format stream-json.\n");
		exit(2);
	}
	if (inputFormat && (hasFlag("-p") || hasFlag("--print") || hasFlag("--auto-resume"))) {
		writeStderr("error: stream input cannot be combined with -p/--print or --auto-resume.\n");
		exit(2);
	}
	if (askViaStdin && outputFormat !== "stream-json") {
		writeStderr("error: --ask-stdin requires --output-format stream-json.\n");
		exit(2);
	}
	const maxTurnsOverride = resolveMaxTurns();
	const maxMsOverride = resolveMaxMs();
	const appendSystemPrompt = resolveAppendSystemPrompt();
	const modelOverride = resolveModelArg();
	const permFlags = resolvePermissionFlags();
	const botPolicy = resolveBotPolicy();
	const autoResumeEnabled = !isDevelopmentChild() && hasFlag("--auto-resume");
	// --best-of-n: orchestrate N isolated children and exit (never falls through
	// into the single-run engine). Parse guards exit 2 before resolvePrompt.
	const bestOfN = resolveBestOfN();
	const superAgentEnabled = hasFlag("--super-agent");
	if (
		superAgentEnabled &&
		(bestOfN !== null ||
			autoResumeEnabled ||
			jsonSchema !== null ||
			maxTurnsOverride !== undefined ||
			maxMsOverride !== undefined ||
			Boolean(appendSystemPrompt) ||
			Boolean(botPolicy))
	) {
		writeStderr(
			"error: --super-agent cannot be combined with --best-of-n, --auto-resume, --json-schema, --max-turns, --max-time, --append-system-prompt, or --bot-policy.\n",
		);
		exit(2);
	}
	if (inputFormat && bestOfN !== null) {
		writeStderr("error: stream input cannot be combined with --best-of-n.\n");
		exit(2);
	}

	return {
		jsonSchema,
		outputFormat,
		askViaStdin,
		inputFormat,
		maxTurnsOverride,
		maxMsOverride,
		appendSystemPrompt,
		modelOverride,
		permFlags,
		botPolicy,
		autoResumeEnabled,
		bestOfN,
		superAgentEnabled,
	};
}

/** Dispatch `--best-of-n` orchestration and exit when configured. */
export async function maybeRunBestOfNAndExit(opts: {
	bestOfN: number | null;
	autoResumeEnabled: boolean;
	outputFormat: "text" | "json" | "stream-json";
	prompt: string;
	parentArgv?: string[];
	cwd?: string;
	writeStderr?: (chunk: string) => void;
	exit?: (code: number) => never;
}): Promise<void> {
	if (opts.bestOfN === null) return;
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const exit: (code: number) => never = opts.exit ?? ((code: number) => process.exit(code));
	if (opts.autoResumeEnabled) {
		writeStderr("error: --best-of-n cannot be combined with --auto-resume.\n");
		exit(2);
	}
	if (opts.outputFormat === "stream-json") {
		// N isolated children would each emit their own terminal result line,
		// violating the single-terminal-result contract.
		writeStderr("error: --best-of-n cannot be combined with --output-format stream-json.\n");
		exit(2);
	}
	try {
		const result = await runBestOfN({
			n: opts.bestOfN,
			prompt: opts.prompt,
			parentArgv: opts.parentArgv ?? process.argv.slice(2),
			cwd: opts.cwd ?? process.cwd(),
			outputFormat: opts.outputFormat,
		});
		emitBestOfNResult(result, opts.outputFormat);
		exit(result.exitCode);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		writeStderr(`error: ${msg}\n`);
		exit(2);
	}
}
