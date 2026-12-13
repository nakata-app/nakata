import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { forbiddenKey, frameReader, objectValue, safeId, safePath, safeText } from "../peer-mcp/bridge-validation.ts";
import { PERMISSION_MODES, type PermissionMode } from "../permission/types.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

export type AgentTaskStatus = "running" | "cancelling" | "succeeded" | "failed" | "cancelled";

export interface AgentTaskEvent {
	seq: number;
	at: string;
	type: string;
	data: unknown;
}

export interface AgentTaskSnapshot {
	id: string;
	parentTaskId?: string;
	status: AgentTaskStatus;
	cwd: string;
	startedAt: string;
	updatedAt: string;
	endedAt?: string;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	sessionId?: string;
	resultText: string;
	error?: string;
	eventCount: number;
	droppedBefore: number;
}

export interface StartAgentTaskInput {
	prompt: string;
	cwd?: string;
	model?: string;
	maxTimeSeconds?: number;
	maxTurns?: number;
	permissionMode?: PermissionMode;
	allowedTools?: string[];
	disallowedTools?: string[];
	lean?: boolean;
	resumeSessionId?: string;
	parentTaskId?: string;
}

export interface AgentTaskManagerOptions {
	allowedRoots: string[];
	runner: { command: string; prefixArgs?: string[] };
	maxConcurrent?: number;
	maxEventsPerTask?: number;
	env?: NodeJS.ProcessEnv;
}

interface TaskRecord extends AgentTaskSnapshot {
	child: ChildProcess;
	events: AgentTaskEvent[];
	nextSeq: number;
	stdoutReader: (chunk: Buffer | string) => void;
	stderrReader: (chunk: Buffer | string) => void;
	cancelRequested: boolean;
	timedOut?: boolean;
	deadline?: ReturnType<typeof setTimeout>;
	killTimer?: ReturnType<typeof setTimeout>;
	closed: Promise<void>;
	finish: () => void;
	eventBytes: number;
	eventSizes: number[];
}

const MAX_PROMPT_CHARS = 200_000;
const MAX_TEXT_CHARS = 256_000;
const MAX_LINE_CHARS = 256 * 1024;
const MAX_TASKS = 64;
const MAX_EVENT_BYTES = 512 * 1024;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("invalid numeric task limit");
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function validateToolRules(value: string[] | undefined, label: string): string[] {
	if (!value) return [];
	if (!Array.isArray(value) || value.length > 64) throw new Error(`${label} must contain at most 64 rules`);
	return value.map((item) => {
		if (typeof item !== "string" || item.length === 0 || item.length > 500 || !safeText(item)) {
			throw new Error(`${label} contains an invalid rule`);
		}
		return item;
	});
}

function sanitizeUnknown(value: unknown, depth = 0): unknown {
	if (depth > 8) return "[truncated]";
	if (typeof value === "string") return redactSecrets(value.slice(0, MAX_TEXT_CHARS)).text;
	if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitizeUnknown(item, depth + 1));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
			if (!forbiddenKey(key) && safeText(key)) out[key] = sanitizeUnknown(item, depth + 1);
		}
		return out;
	}
	return typeof value === "number" && !Number.isFinite(value) ? null : value;
}
export class AgentTaskManager {
	private readonly allowedRoots: string[];
	private readonly runner: { command: string; prefixArgs: string[] };
	private readonly maxConcurrent: number;
	private readonly maxEventsPerTask: number;
	private readonly childEnv: NodeJS.ProcessEnv;
	private readonly tasks = new Map<string, TaskRecord>();
	private shuttingDown = false;

	constructor(opts: AgentTaskManagerOptions) {
		if (!opts.allowedRoots.length) throw new Error("at least one allowed root is required");
		this.allowedRoots = opts.allowedRoots.map((root) => this.canonicalDirectory(root));
		this.runner = { command: opts.runner.command, prefixArgs: opts.runner.prefixArgs ?? [] };
		this.maxConcurrent = clampInt(opts.maxConcurrent, 4, 1, 32);
		this.maxEventsPerTask = clampInt(opts.maxEventsPerTask, 1_000, 50, 10_000);
		this.childEnv = { ...process.env, ...(opts.env ?? {}) };
	}

	start(input: StartAgentTaskInput): AgentTaskSnapshot {
		if (this.shuttingDown) throw new Error("task manager closed");
		if (!objectValue(input) || Object.keys(input).some(forbiddenKey)) throw new Error("invalid task input");
		const running = [...this.tasks.values()].filter(
			(task) => task.status === "running" || task.status === "cancelling",
		).length;
		if (running >= this.maxConcurrent) {
			throw new Error(`concurrency limit reached (${this.maxConcurrent})`);
		}

		if (typeof input.prompt !== "string" || input.prompt.length > MAX_PROMPT_CHARS || !safeText(input.prompt, true)) throw new Error("invalid prompt");
		if (input.resumeSessionId !== undefined && !safeId(input.resumeSessionId)) throw new Error("invalid session id");
		if (input.parentTaskId !== undefined && !safeId(input.parentTaskId)) throw new Error("invalid parent task id");
		const prompt = input.prompt.trim();
		if (!prompt) throw new Error("prompt is required");
		if (prompt.length > MAX_PROMPT_CHARS) throw new Error("prompt is too large");

		const cwd = this.resolveAuthorizedCwd(input.cwd);
		const permissionMode = input.permissionMode ?? "autoMode";
		if (!PERMISSION_MODES.includes(permissionMode)) throw new Error("invalid permission mode");
		if (permissionMode === "bypassPermissions") {
			throw new Error("bypassPermissions is not available through the agent task bridge");
		}

		const args = this.buildArgs({
			...input,
			prompt,
			cwd,
			permissionMode,
			allowedTools: validateToolRules(input.allowedTools, "allowedTools"),
			disallowedTools: validateToolRules(input.disallowedTools, "disallowedTools"),
		});
		if (this.tasks.size >= MAX_TASKS) {
			const oldest = [...this.tasks.values()].find((task) => task.status !== "running" && task.status !== "cancelling");
			if (!oldest) throw new Error("task capacity reached");
			this.tasks.delete(oldest.id);
		}
		const id = randomUUID();
		const now = new Date().toISOString();
		const child = spawn(this.runner.command, [...this.runner.prefixArgs, ...args], {
			cwd,
			env: this.childEnv,
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});

		let finish!: () => void;
		const closed = new Promise<void>((resolveDone) => { finish = resolveDone; });
		const record: TaskRecord = {
			id,
			parentTaskId: input.parentTaskId,
			status: "running",
			cwd,
			startedAt: now,
			updatedAt: now,
			resultText: "",
			eventCount: 0,
			droppedBefore: 0,
			child,
			events: [],
			nextSeq: 1,
			stdoutReader: () => undefined,
			stderrReader: () => undefined,
			cancelRequested: false,
			closed, finish, eventBytes: 0, eventSizes: [],
		};
		this.tasks.set(id, record);
		this.bindChild(record);
		record.deadline = setTimeout(() => {
			record.timedOut = true;
			record.error = "task timed out";
			this.cancel(record.id);
		}, (input.maxTimeSeconds ?? 900) * 1000);
		record.deadline.unref?.();
		return this.snapshot(record);
	}

	continueTask(taskId: string, prompt: string, overrides: Omit<StartAgentTaskInput, "prompt" | "resumeSessionId" | "parentTaskId"> = {}): AgentTaskSnapshot {
		const prior = this.mustGet(taskId);
		if (!prior.sessionId) throw new Error("task has no resumable session id yet");
		if (prior.status === "running" || prior.status === "cancelling") throw new Error("task is still running");
		return this.start({
			...overrides,
			prompt,
			cwd: prior.cwd,
			resumeSessionId: prior.sessionId,
			parentTaskId: prior.id,
		});
	}

	get(taskId: string): AgentTaskSnapshot {
		return this.snapshot(this.mustGet(taskId));
	}

	follow(taskId: string, after = 0, limit = 100): { task: AgentTaskSnapshot; events: AgentTaskEvent[]; nextCursor: number } {
		const task = this.mustGet(taskId);
		if (!Number.isSafeInteger(after) || after < 0 || after >= task.nextSeq) throw new Error("invalid poll cursor");
		const safeLimit = clampInt(limit, 100, 1, 500);
		const events = task.events.filter((event) => event.seq > Math.max(0, after)).slice(0, safeLimit);
		return {
			task: this.snapshot(task),
			events,
			nextCursor: events.at(-1)?.seq ?? Math.max(0, after),
		};
	}
	cancel(taskId: string): AgentTaskSnapshot {
		const task = this.mustGet(taskId);
		if (task.status !== "running") return this.snapshot(task);
		clearTimeout(task.deadline);
		task.cancelRequested = true;
		task.status = "cancelling";
		this.touch(task);
		this.appendEvent(task, "lifecycle", { state: "cancelling" });
		this.terminate(task.child, "SIGTERM");
		task.killTimer = setTimeout(() => {
			if (task.status === "running" || task.status === "cancelling") this.terminate(task.child, "SIGKILL");
		}, 3_000);
		task.killTimer.unref?.();
		return this.snapshot(task);
	}

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		for (const task of this.tasks.values()) {
			if (task.status === "running" || task.status === "cancelling") this.cancel(task.id);
		}
		await Promise.all([...this.tasks.values()].map((task) => task.closed));
	}

	private buildArgs(input: StartAgentTaskInput & { cwd: string; permissionMode: PermissionMode; allowedTools: string[]; disallowedTools: string[] }): string[] {
		const args = [
			"-p", input.prompt,
			"--output-format", "stream-json",
			"--max-time", String(clampInt(input.maxTimeSeconds, 900, 1, 3_600)),
			"--max-turns", String(clampInt(input.maxTurns, 80, 1, 400)),
		];
		if (input.resumeSessionId) args.push("--resume", input.resumeSessionId);
		if (input.model) {
			if (typeof input.model !== "string" || input.model.length > 200 || !safeText(input.model)) throw new Error("invalid model");
			args.push("--model", input.model);
		}
		if (input.permissionMode === "autoMode") args.push("--auto");
		else args.push("--permission-mode", input.permissionMode);
		if (input.allowedTools.length) args.push("--allowedTools", input.allowedTools.join(","));
		if (input.disallowedTools.length) args.push("--disallowedTools", input.disallowedTools.join(","));
		if (input.lean !== false) args.push("--lean");
		return args;
	}

	private bindChild(task: TaskRecord): void {
		task.stdoutReader = frameReader((line) => this.handleStdoutLine(task, line), () => this.appendEvent(task, "error", {message:"stdout line exceeded MCP bridge limit and was dropped"}), MAX_LINE_CHARS);
		task.stderrReader = frameReader((line) => this.appendEvent(task, "diagnostic", { content: redactSecrets(line).text }), () => this.appendEvent(task, "error", {message:"stderr line exceeded MCP bridge limit and was dropped"}), MAX_LINE_CHARS);
		task.child.stdout?.on("data", task.stdoutReader);
		task.child.stderr?.on("data", task.stderrReader);
		task.child.on("error", (error) => {
			task.error = redactSecrets(error.message).text;
			this.appendEvent(task, "error", { message: task.error });
		});
		task.child.once("close", (code, signal) => {
			clearTimeout(task.deadline);
			clearTimeout(task.killTimer);
			task.child.stdout?.removeAllListeners("data");
			task.child.stderr?.removeAllListeners("data");
			task.stdoutReader("\n");
			task.stderrReader("\n");
			task.stdoutReader = () => undefined;
			task.stderrReader = () => undefined;
			task.exitCode = code;
			task.signal = signal;
			task.status = task.timedOut ? "failed" : task.cancelRequested ? "cancelled" : code === 0 && !task.error ? "succeeded" : "failed";
			task.endedAt = new Date().toISOString();
			this.touch(task);
			this.appendEvent(task, "lifecycle", { state: task.status, exitCode: code, signal });
			task.finish();
		});
	}

	private handleStdoutLine(task: TaskRecord, line: string): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.appendEvent(task, "stdout", { content: redactSecrets(line).text });
			return;
		}
		if (!objectValue(parsed)) return;
		const safe = sanitizeUnknown(parsed) as Record<string, unknown>;
		const type = typeof safe.type === "string" ? safe.type : "event";
		if (type === "text" && typeof safe.content === "string") {
			task.resultText = (task.resultText + safe.content).slice(-MAX_TEXT_CHARS);
		}
		if (type === "result") {
			if (safeId(safe.session_id)) task.sessionId = safe.session_id;
			if (safe.is_error === true && !task.error) task.error = "Nakata reported an unsuccessful result";
		}
		if (type === "error" && typeof safe.content === "string") task.error = safe.content;
		this.appendEvent(task, type, safe);
	}

	private appendEvent(task: TaskRecord, type: string, data: unknown): void {
		const event: AgentTaskEvent = {
			seq: task.nextSeq++,
			at: new Date().toISOString(),
			type,
			data,
		};
		const size = Buffer.byteLength(JSON.stringify(event));
		task.eventCount += 1;
		if (size > MAX_EVENT_BYTES) {
			while (task.events.length) task.events.shift();
			task.eventSizes = [];
			task.eventBytes = 0;
			task.droppedBefore = event.seq;
			return;
		}
		task.events.push(event);
		task.eventSizes.push(size);
		task.eventBytes += size;
		while (task.events.length > this.maxEventsPerTask || task.eventBytes > MAX_EVENT_BYTES) {
			task.eventBytes -= task.eventSizes.shift() ?? 0;
			const removed = task.events.shift();
			if (removed) task.droppedBefore = removed.seq;
		}
		this.touch(task);
	}

	private resolveAuthorizedCwd(candidate?: string): string {
		if (candidate !== undefined && (typeof candidate !== "string" || !safePath(candidate))) throw new Error("invalid cwd");
		const target = this.canonicalDirectory(candidate ?? this.allowedRoots[0]!);
		const allowed = this.allowedRoots.some((root) => {
			const rel = relative(root, target);
			return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
		});
		if (!allowed) throw new Error(`cwd is outside SVELKA_AGENT_ALLOWED_ROOTS: ${target}`);
		return target;
	}

	private canonicalDirectory(path: string): string {
		assertNoSymlinkAncestors(path, "agent cwd");
		const real = realpathSync(resolve(path));
		if (!statSync(real).isDirectory()) throw new Error(`not a directory: ${path}`);
		return real;
	}

	private mustGet(taskId: string): TaskRecord {
		if (!safeId(taskId)) throw new Error("invalid task id");
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`unknown task id: ${taskId}`);
		return task;
	}

	private snapshot(task: TaskRecord): AgentTaskSnapshot {
		return {
			id: task.id,
			parentTaskId: task.parentTaskId,
			status: task.status,
			cwd: task.cwd,
			startedAt: task.startedAt,
			updatedAt: task.updatedAt,
			endedAt: task.endedAt,
			exitCode: task.exitCode,
			signal: task.signal,
			sessionId: task.sessionId,
			resultText: task.resultText,
			error: task.error,
			eventCount: task.eventCount,
			droppedBefore: task.droppedBefore,
		};
	}

	private touch(task: TaskRecord): void {
		task.updatedAt = new Date().toISOString();
	}

	private terminate(child: ChildProcess, signal: NodeJS.Signals): void {
		if (!child.pid) return;
		try {
			if (process.platform !== "win32") process.kill(-child.pid, signal);
			else child.kill(signal);
		} catch {
			try { child.kill(signal); } catch { /* already gone */ }
		}
	}
}
