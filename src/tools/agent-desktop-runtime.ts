// Agent Desktop CLI runtime: process execution, isolated env, output/result parsing,
// session/sandbox tracking, shared input validators, and tool definition factory.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const OUTPUT_LIMIT = 96_000;
export const ERROR_LIMIT = 8_000;
export const DEFAULT_PROCESS_TIMEOUT_MS = 25_000;
export const MAX_PROCESS_TIMEOUT_MS = 60_000;
export const MAX_TEXT_CHARS = 8_000;
export const MAX_APP_CHARS = 256;
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

const REF_PATTERN = /^@[A-Za-z0-9_-]{1,64}:e\d{1,8}$/;
const WINDOW_PATTERN = /^w-[A-Za-z0-9_-]{1,64}$/;
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const SANDBOX_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

const KEY_MODIFIERS = new Set(["cmd", "meta", "ctrl", "alt", "shift"]);
const KEY_NAMES = new Set([
	"return", "escape", "tab", "space", "up", "down", "left", "right", "home", "end",
	"pageup", "pagedown", "backspace", "delete", "comma", "period", "slash", "semicolon",
	"quote", "leftbracket", "rightbracket", "backslash", "minus", "equal", "grave", "plus",
	...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

export type ComputerAction =
	| "click"
	| "double-click"
	| "right-click"
	| "type"
	| "set-value"
	| "clear"
	| "focus"
	| "select"
	| "toggle"
	| "check"
	| "uncheck"
	| "expand"
	| "collapse"
	| "scroll"
	| "scroll-to"
	| "press";

export interface ComputerCommandResult {
	stdout: string;
	stderr: string;
	code: number;
}

export interface ComputerToolOptions {
	binary?: string;
	sandbox?: string;
	hostOnly?: boolean;
	run?: (
		args: string[],
		ctx: ToolContext,
		timeoutMs: number,
	) => Promise<ComputerCommandResult>;
}

export function validateKeyCombo(value: unknown): string {
	const key = nonEmptyString(value, "key", 32);
	const parts = key.split("+");
	const primary = parts.pop()!;
	const punctuationKeys = [",", ".", "/", ";", "'", "[", "]", "\\", "-", "=", "`"];
	if (
		!(
			KEY_NAMES.has(primary.toLowerCase()) ||
			/^[a-zA-Z0-9]$/.test(primary) ||
			punctuationKeys.includes(primary)
		)
	) {
		throw new Error(`Unsupported key name in combo: ${primary}`);
	}
	if (parts.length > 4 || parts.some((part) => !KEY_MODIFIERS.has(part.toLowerCase()))) {
		throw new Error("Key combo modifiers must be cmd, meta, ctrl, alt or shift.");
	}
	const normalized = parts.map((part) => part.toLowerCase());
	if (new Set(normalized).size !== normalized.length) {
		throw new Error("Duplicate key modifiers are not allowed.");
	}
	return key;
}

export function validateSandboxName(value: unknown, field = "sandbox"): string {
	const name = nonEmptyString(value, field, 32);
	if (!SANDBOX_NAME_PATTERN.test(name)) {
		throw new Error(
			`${field} must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit`,
		);
	}
	return name;
}

export function optionalSandboxName(value: unknown, field = "sandbox"): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return validateSandboxName(value, field);
}

function applySandboxExec(args: string[], options: ComputerToolOptions): string[] {
	if (!options.sandbox || options.hostOnly) return args;
	return ["sandbox", "exec", options.sandbox, "--", ...args];
}

export function bounded(value: string, limit: number): string {
	if (value.length <= limit) return value;
	const head = Math.floor(limit * 0.7);
	const tail = limit - head;
	return `${value.slice(0, head)}\n[output truncated: ${value.length - limit} characters omitted]\n${value.slice(-tail)}`;
}

export function nonEmptyString(value: unknown, field: string, max = 512): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	const result = value.trim();
	if (!result) throw new Error(`${field} is required`);
	if (result.length > max) throw new Error(`${field} exceeds ${max} characters`);
	return result;
}

export function optionalString(value: unknown, field: string, max = 512): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return nonEmptyString(value, field, max);
}

export function boundedInteger(
	value: unknown,
	field: string,
	fallback: number,
	min: number,
	max: number,
): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${field} must be a number`);
	}
	const result = Math.floor(value);
	if (result < min || result > max) {
		throw new Error(`${field} must be between ${min} and ${max}`);
	}
	return result;
}

export function validateApp(input: Record<string, unknown>): string {
	const app = nonEmptyString(input.app, "app", MAX_APP_CHARS);
	if (app.startsWith("-") || app.includes("/") || app.includes("\\")) {
		throw new Error("app must be an application display name or bundle id, not a path or option");
	}
	return app;
}

export function validateRef(value: unknown): string {
	const ref = nonEmptyString(value, "ref", 96);
	if (!REF_PATTERN.test(ref)) {
		throw new Error("ref must be a snapshot-qualified Agent Desktop ref such as @s8f3k2p9:e12");
	}
	return ref;
}

export function validateWindowId(value: unknown): string {
	const id = nonEmptyString(value, "windowId", 80);
	if (!WINDOW_PATTERN.test(id)) throw new Error("windowId has an invalid format (expected w-...)");
	return id;
}

export function validateOptionalWindowId(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return validateWindowId(value);
}

export function addFlag(args: string[], flag: string, value: string | undefined): void {
	if (value !== undefined) args.push(flag, value);
}

export function nonEmptyStringAllowEmpty(value: unknown, field: string, max: number): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	if (value.length > max) throw new Error(`${field} exceeds ${max} characters`);
	return value;
}

/** Shared post-action/snapshot waitFor / waitForGone / waitTimeoutMs validator & flag builder. */
export function appendWaitForFlags(
	args: string[],
	input: Record<string, unknown>,
	strictWaitTimeoutDependency = false,
): number {
	const waitFor = optionalString(input.waitFor, "waitFor", 512);
	const waitForGone = optionalString(input.waitForGone, "waitForGone", 512);
	if (waitFor && waitForGone) throw new Error("provide only one of waitFor or waitForGone");
	addFlag(args, "--wait-for", waitFor);
	addFlag(args, "--wait-for-gone", waitForGone);
	if (waitFor || waitForGone) {
		const waitTimeout = boundedInteger(input.waitTimeoutMs, "waitTimeoutMs", 30_000, 1_000, 30_000);
		args.push("--wait-timeout", String(waitTimeout));
		return waitTimeout;
	}
	if (strictWaitTimeoutDependency && input.waitTimeoutMs !== undefined) {
		throw new Error("waitTimeoutMs requires waitFor or waitForGone");
	}
	return 0;
}

function defaultBinary(): string {
	const packageRoot = join(
		homedir(),
		".nakata",
		"tools",
		"agent-desktop",
		"node_modules",
		"agent-desktop",
		"bin",
	);
	const platform =
		process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	const suffix = platform === "win32" ? ".exe" : "";
	const native = join(packageRoot, `agent-desktop-${platform}-${arch}${suffix}`);
	if (existsSync(native)) return native;
	const launcher = join(
		homedir(),
		".nakata",
		"tools",
		"agent-desktop",
		"node_modules",
		".bin",
		"agent-desktop",
	);
	return existsSync(launcher) ? launcher : "agent-desktop";
}

function resolveBinary(ctx: ToolContext, configured?: string): string {
	const override =
		configured ?? ctx.env.NAKATA_AGENT_DESKTOP_BIN ?? process.env.NAKATA_AGENT_DESKTOP_BIN;
	if (override) return nonEmptyString(override, "agent desktop binary", 1_024);
	return defaultBinary();
}

export function makeSession(ctx: ToolContext, requested?: string): string {
	if (requested) {
		if (!SESSION_PATTERN.test(requested)) {
			throw new Error("session must contain only letters, digits, hyphens or underscores (max 80)");
		}
		return requested;
	}
	const source = [
		ctx.cwd,
		ctx.taskSessionId ?? "no-task-session",
		ctx.swarmSessionId ?? "no-swarm-session",
	].join("\0");
	return `nakata-${createHash("sha256").update(source).digest("hex").slice(0, 16)}`;
}

function makeAgentId(ctx: ToolContext, requested?: string): string {
	const candidate = requested ?? ctx.env.AGENT_DESKTOP_AGENT_ID ?? "main";
	if (!AGENT_ID_PATTERN.test(candidate)) {
		throw new Error("agentId must contain 1-64 letters, digits, hyphens or underscores");
	}
	return candidate;
}

export const overlaySessionByBase = new Map<string, string>();
const activeSandboxByBase = new Map<string, string>();

export function setSessionSandbox(
	ctx: ToolContext,
	input: Record<string, unknown>,
	sandbox: string | undefined,
): void {
	const requested = makeSession(ctx, optionalString(input.session, "session", 80));
	if (sandbox) activeSandboxByBase.set(requested, sandbox);
	else activeSandboxByBase.delete(requested);
}

export function getSessionSandbox(
	ctx: ToolContext,
	input: Record<string, unknown>,
): string | undefined {
	const requested = makeSession(ctx, optionalString(input.session, "session", 80));
	return activeSandboxByBase.get(requested);
}

export function commonArgs(ctx: ToolContext, input: Record<string, unknown>): string[] {
	const requested = makeSession(ctx, optionalString(input.session, "session", 80));
	const session = overlaySessionByBase.get(requested) ?? requested;
	const agentId = makeAgentId(ctx, optionalString(input.agentId, "agentId", 64));
	const args = ["--session", session, "--agent-id", agentId];
	addFlag(args, "--trace", optionalString(input.tracePath, "tracePath", 4_096));
	if (input.traceStrict === true) args.push("--trace-strict");
	return args;
}

function safeEnvironment(ctx: ToolContext): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TZ", "LANG",
		"LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "USERPROFILE",
		"AGENT_DESKTOP_SANDBOX",
	]) {
		const value = ctx.env[key] ?? process.env[key];
		if (typeof value === "string") env[key] = value;
	}
	env.AGENT_DESKTOP_HOME =
		ctx.env.AGENT_DESKTOP_HOME ??
		process.env.AGENT_DESKTOP_HOME ??
		join(homedir(), ".nakata", "tools", "agent-desktop", "state");
	return env;
}

function runProcess(
	binary: string,
	args: string[],
	ctx: ToolContext,
	timeoutMs: number,
): Promise<ComputerCommandResult> {
	return new Promise((resolve, reject) => {
		if (ctx.signal?.aborted) {
			reject(new Error("Computer Use cancelled before start."));
			return;
		}
		const child = spawn(binary, args, {
			cwd: ctx.cwd,
			env: safeEnvironment(ctx),
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		// Decode with StringDecoder so a multi-byte UTF-8 char split across two
		// data chunks is not turned into replacement characters.
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		const append = (current: string, text: string): string => {
			if (!text) return current;
			const next = current + text;
			if (next.length <= OUTPUT_LIMIT) return next;
			let start = next.length - OUTPUT_LIMIT;
			// Do not start the retained tail on an orphaned low surrogate.
			const code = next.charCodeAt(start);
			if (code >= 0xdc00 && code <= 0xdfff) start += 1;
			return next.slice(start);
		};
		const onStdout = (chunk: Buffer): void => {
			stdout = append(stdout, outDec.write(chunk));
		};
		const onStderr = (chunk: Buffer): void => {
			stderr = append(stderr, errDec.write(chunk));
		};
		const killTree = (): void => {
			try {
				if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		};
		const forceDetachPipes = (): void => {
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.unref();
		};
		const cleanup = (): void => {
			clearTimeout(timer);
			ctx.signal?.removeEventListener("abort", onAbort);
			child.stdout?.off("data", onStdout);
			child.stderr?.off("data", onStderr);
		};
		const flushDecoders = (): void => {
			// Flush the decoder's internal buffer on close. A complete trailing char
			// is emitted; an incomplete trailing byte sequence becomes a single
			// U+FFFD (StringDecoder semantics), not a per-chunk corruption.
			const tailOut = outDec.end();
			const tailErr = errDec.end();
			if (tailOut) stdout = append(stdout, tailOut);
			if (tailErr) stderr = append(stderr, tailErr);
		};
		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			cleanup();
			flushDecoders();
			fn();
		};
		const timer = setTimeout(() => {
			killTree();
			finish(() => {
				forceDetachPipes();
				resolve({
					stdout,
					stderr: `${stderr}\nComputer Use timed out after ${timeoutMs}ms.`,
					code: 124,
				});
			});
		}, timeoutMs);
		const onAbort = (): void => {
			killTree();
			finish(() => {
				forceDetachPipes();
				resolve({
					stdout,
					stderr: `${stderr}\nComputer Use cancelled.`,
					code: 130,
				});
			});
		};
		ctx.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", onStdout);
		child.stderr?.on("data", onStderr);
		child.on("error", (error) => finish(() => reject(error)));
		child.on("close", (code) => finish(() => resolve({ stdout, stderr, code: code ?? 1 })));
	});
}

export function parseCommandResult(result: ComputerCommandResult): ToolResultData {
	const stdout = result.stdout.trim();
	const stderr = bounded(result.stderr.trim(), ERROR_LIMIT);
	let envelope: Record<string, unknown> | null = null;
	if (stdout) {
		try {
			const parsed: unknown = JSON.parse(stdout);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				envelope = parsed as Record<string, unknown>;
			}
		} catch {
			// Keep bounded plain output below; do not guess JSON fragments.
		}
	}
	if (envelope) {
		const ok = envelope.ok === true;
		const body = ok ? (envelope.data ?? envelope) : (envelope.error ?? envelope);
		const content = bounded(JSON.stringify(body, null, 2), OUTPUT_LIMIT);
		const suffix = stderr ? `\n\nstderr:\n${stderr}` : "";
		return { content: content + suffix, isError: !ok || result.code !== 0 };
	}
	const content = [stdout, stderr ? `stderr:\n${stderr}` : ""].filter(Boolean).join("\n\n");
	return {
		content: bounded(
			content || `Agent Desktop exited with code ${result.code} and no output.`,
			OUTPUT_LIMIT,
		),
		isError: result.code !== 0,
	};
}

export async function runRaw(
	args: string[],
	ctx: ToolContext,
	options: ComputerToolOptions,
	timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
): Promise<ComputerCommandResult> {
	const binary = resolveBinary(ctx, options.binary);
	const effectiveArgs = applySandboxExec(args, options);
	return (options.run ?? ((a, c, t) => runProcess(binary, a, c, t)))(
		effectiveArgs,
		ctx,
		Math.min(MAX_PROCESS_TIMEOUT_MS, Math.max(1_000, timeoutMs)),
	);
}

export async function executeArgs(
	args: string[],
	ctx: ToolContext,
	options: ComputerToolOptions,
	timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
): Promise<ToolResultData> {
	try {
		if (ctx.signal?.aborted) return { content: "Computer Use cancelled before start.", isError: true };
		const result = await runRaw(args, ctx, options, timeoutMs);
		return parseCommandResult(result);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes("ENOENT")) {
			return {
				content:
					"Agent Desktop binary not found. Install agent-desktop locally or set NAKATA_AGENT_DESKTOP_BIN to its absolute path.",
				isError: true,
			};
		}
		return { content: `Computer Use failed: ${message}`, isError: true };
	}
}

export function defineTool(
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[],
	readOnly: boolean,
	run: (
		input: Record<string, unknown>,
		ctx: ToolContext,
		options: ComputerToolOptions,
	) => Promise<ToolResultData>,
	options: ComputerToolOptions,
): Tool {
	return {
		name,
		description,
		inputSchema: {
			type: "object",
			properties: {
				...properties,
				...(options.hostOnly
					? {}
					: {
							sandbox: {
								type: "string",
								maxLength: 32,
								description:
									"Optional running Agent Desktop sandbox name (1-32 lowercase letters, digits or hyphens) to execute this command inside via 'sandbox exec <name> --'.",
							},
						}),
				session: {
					type: "string",
					description:
						"Optional stable Agent Desktop session namespace. Omit to use the current Nakata task context.",
				},
				agentId: {
					type: "string",
					description:
						"Optional per-agent id (1-64 letters, digits, hyphens or underscores) to isolate refs for parallel agents.",
				},
				tracePath: {
					type: "string",
					maxLength: 4096,
					description: "Optional JSONL trace output path for this command.",
				},
				traceStrict: {
					type: "boolean",
					description: "Fail before action if trace setup or pre-action write fails.",
				},
			},
			required,
			additionalProperties: false,
		},
		readOnly,
		...(readOnly
			? {
					concurrencySafe: [
						"ComputerStatus",
						"ComputerListApps",
						"ComputerListWindows",
						"ComputerGet",
						"ComputerIs",
						"ComputerSandboxStatus",
					].includes(name),
				}
			: {}),
		execute: async (input, ctx) => {
			const explicitSandbox = typeof input.sandbox === "string" ? input.sandbox.trim() : undefined;
			const sandbox = options.hostOnly
				? undefined
				: explicitSandbox === "host" || explicitSandbox === "none"
					? undefined
					: optionalSandboxName(
							input.sandbox ??
								getSessionSandbox(ctx, input) ??
								ctx.env.AGENT_DESKTOP_SANDBOX ??
								process.env.AGENT_DESKTOP_SANDBOX,
						);
			const scopedOptions = sandbox ? { ...options, sandbox } : options;
			return run(input, ctx, scopedOptions);
		},
	};
}
