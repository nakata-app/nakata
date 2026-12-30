// Budget limits, output normalization, and exit-code interpretation for the Bash tool.
import { backgroundLabelFor } from "./bg-process.ts";
import { cleanTerminalOutput } from "./terminal-clean.ts";
import type { ToolResultData } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 300_000; // 5 min (reference default)
const MAX_TIMEOUT_MS = 600_000; // 10 min (reference hard cap)
const BASH_MAX_OUTPUT_DEFAULT = 30_000; // chars (reference maxResultSizeChars)
const BASH_MAX_OUTPUT_UPPER = 150_000; // chars (reference upper limit)

function envInt(name: string): number | undefined {
	const raw = process.env[name];
	if (!raw) return undefined;
	const n = Number.parseInt(raw, 10);
	return Number.isNaN(n) || n <= 0 ? undefined : n;
}

export function defaultTimeoutMs(): number {
	return envInt("BASH_DEFAULT_TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS;
}

export function maxTimeoutMs(): number {
	return Math.max(envInt("BASH_MAX_TIMEOUT_MS") ?? MAX_TIMEOUT_MS, defaultTimeoutMs());
}

export function maxOutputChars(): number {
	return Math.min(envInt("BASH_MAX_OUTPUT_LENGTH") ?? BASH_MAX_OUTPUT_DEFAULT, BASH_MAX_OUTPUT_UPPER);
}

export function resolveCommandTimeoutMs(rawTimeout: unknown): number {
	// Only a positive, finite timeout is honoured (0 / negative / NaN / Infinity
	// fall back to default so timeout:0 never SIGTERMs on the next tick).
	const valid =
		typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
			? rawTimeout
			: undefined;
	return Math.min(valid ?? defaultTimeoutMs(), maxTimeoutMs());
}

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** Keep head + tail when output exceeds the cap; tail usually holds errors. */
export function truncateOutput(s: string, max: number): string {
	if (s.length <= max) return s;
	const half = Math.floor(max / 2);
	// Cut on surrogate-pair boundaries so an emoji / astral CJK glyph at either
	// splice point is not left as a lone surrogate (which renders as U+FFFD).
	let headEnd = half;
	if (isHighSurrogate(s.charCodeAt(headEnd - 1))) headEnd -= 1;
	let tailStart = s.length - half;
	if (isLowSurrogate(s.charCodeAt(tailStart))) tailStart += 1;
	const head = s.slice(0, headEnd);
	const tail = s.slice(tailStart);
	const omitted = s.length - headEnd - (s.length - tailStart);
	return `${head}\n\n[... output truncated: ${omitted} characters omitted; rerun with head/tail/grep or redirect to a file ...]\n\n${tail}`;
}

/**
 * Strip leading and trailing blank (whitespace-only) lines, preserving interior
 * blank lines and any leading indentation on content lines.
 */
export function stripEmptyLines(content: string): string {
	const lines = content.split("\n");
	let start = 0;
	while (start < lines.length && lines[start]?.trim() === "") start++;
	let end = lines.length - 1;
	while (end >= 0 && lines[end]?.trim() === "") end--;
	if (start > end) return "";
	return lines.slice(start, end + 1).join("\n");
}

// ── Exit-code semantics ────────────────────────────────────────────────────
// grep/rg exit 1 = no matches; diff exit 1 = files differ; test/[ exit 1 = false;
// find exit 1 = some dirs inaccessible. Only >= 2 is a real failure for these.

interface CommandResultInterpretation {
	isError: boolean;
}

type CommandSemantic = (exitCode: number) => CommandResultInterpretation;

const DEFAULT_SEMANTIC: CommandSemantic = (c) => ({ isError: c !== 0 });

const COMMAND_SEMANTICS = new Map<string, CommandSemantic>([
	["grep", (c) => ({ isError: c >= 2 })],
	["rg", (c) => ({ isError: c >= 2 })],
	["find", (c) => ({ isError: c >= 2 })],
	["diff", (c) => ({ isError: c >= 2 })],
	["test", (c) => ({ isError: c >= 2 })],
	["[", (c) => ({ isError: c >= 2 })],
]);

function lastCommandBaseName(command: string): string {
	const segments = command.split(/\|\||&&|\||;|\n/g);
	const last = segments[segments.length - 1]?.trim() ?? "";
	return last.split(/\s+/)[0] ?? "";
}

export function interpretCommandResult(
	command: string,
	exitCode: number,
): CommandResultInterpretation {
	const base = lastCommandBaseName(command);
	const semantic = COMMAND_SEMANTICS.get(base) ?? DEFAULT_SEMANTIC;
	return semantic(exitCode);
}

export function formatBackgroundHandleResult(id: string, heading: string, label?: string): ToolResultData {
	const named = label ? `${id} (${label})` : id;
	return {
		content:
			`${heading} ${named}\n` +
			`Use BashOutput with bash_id="${id}" to poll output, ` +
			`or KillBash with bash_id="${id}" to terminate it. Continue independent work instead of waiting.`,
	};
}

export interface CompletedRunFields {
	stdout: string;
	stderr: string;
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted?: boolean;
	spawnError?: string;
	detachedId?: string;
}

export function formatRunOutcome(
	command: string,
	res: CompletedRunFields,
	timeoutMs: number,
): ToolResultData {
	if (res.detachedId) {
		return formatBackgroundHandleResult(res.detachedId, "Detached to background process", backgroundLabelFor(res.detachedId));
	}
	if (res.spawnError) {
		return {
			content: `Error: failed to spawn command: ${res.spawnError}`,
			isError: true,
		};
	}

	const rawMerged = res.stdout + res.stderr;
	const cleaned = cleanTerminalOutput(rawMerged);
	const body = stripEmptyLines(truncateOutput(cleaned, maxOutputChars()).trimEnd());

	if (res.timedOut || res.aborted) {
		const sentinel = res.aborted
			? "<error>Command was cancelled before completion.</error>"
			: `<error>Command timed out after ${timeoutMs}ms. Re-run with a higher timeout, run it in the background, or narrow the command so it finishes sooner.</error>`;
		return { content: body ? `${body}\n${sentinel}` : sentinel, isError: true };
	}

	const isRealError =
		res.code !== 0 &&
		(res.code === null || interpretCommandResult(command, res.code).isError);

	if (isRealError) {
		const codeStr =
			res.code !== null
				? String(res.code)
				: res.signal
					? `signal ${res.signal}`
					: "unknown";
		return {
			content: body ? `Exit code ${codeStr}\n${body}` : `Exit code ${codeStr}`,
			isError: true,
		};
	}

	return { content: body || "(no output)" };
}
