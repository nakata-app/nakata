// Background-process registry, module singleton.
//
// Spawns long-running commands detached from the foreground tool call so the
// model can start a server / build / watcher and poll it later via BashOutput.
// Shell selection and env merging match bash.ts conventions exactly.
//
// Design constraints:
//   • Pure node built-ins (node:child_process, node:crypto). Zero new deps.
//   • Bounded memory: retain only the last OUTPUT_CAP_BYTES of stdout+stderr.
//   • Process refs are kept so callers can kill(); no deliberate detach.
//   • spawn errors are recorded synchronously so getOutput() can surface them.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxSpec } from "../sandbox/index.ts";
import {
	posixShellScript,
	resolveProcessTreeKill,
	resolveShellCommand,
} from "./shell.ts";

// ── Config ─────────────────────────────────────────────────────────────────

/** Maximum bytes retained per stream (stdout or stderr). ~1 MB. */
const OUTPUT_CAP_BYTES = 1_048_576;

/** Max retained background entries; oldest FINISHED ones are pruned at the cap. */
const MAX_BG_PROCESSES = 32;

/** Grace period after a graceful kill signal before escalating to SIGKILL. */
const KILL_GRACE_MS = 2_000;

// ── Internal record ────────────────────────────────────────────────────────

interface StreamRing {
	chunks: string[];
	head: number;
	headOffset: number;
	length: number;
}

function createStreamRing(): StreamRing {
	return { chunks: [], head: 0, headOffset: 0, length: 0 };
}

function trimRingFrontSurrogate(ring: StreamRing): void {
	if (ring.head < ring.chunks.length && ring.length > 0) {
		const headChunk = ring.chunks[ring.head]!;
		const code = headChunk.charCodeAt(ring.headOffset);
		if (code >= 0xdc00 && code <= 0xdfff) {
			ring.headOffset += 1;
			ring.length -= 1;
			if (ring.headOffset >= headChunk.length) {
				ring.chunks[ring.head] = "";
				ring.head += 1;
				ring.headOffset = 0;
			}
		}
	}
}

function appendStreamRing(ring: StreamRing, chunk: string): void {
	if (!chunk) return;
	ring.chunks.push(chunk);
	ring.length += chunk.length;
	if (ring.length > OUTPUT_CAP_BYTES) {
		let excess = ring.length - OUTPUT_CAP_BYTES;
		while (excess > 0 && ring.head < ring.chunks.length) {
			const first = ring.chunks[ring.head]!;
			const avail = first.length - ring.headOffset;
			if (excess >= avail) {
				ring.chunks[ring.head] = "";
				ring.head += 1;
				ring.headOffset = 0;
				ring.length -= avail;
				excess -= avail;
			} else {
				ring.headOffset += excess;
				ring.length -= excess;
				excess = 0;
			}
		}
		trimRingFrontSurrogate(ring);
		if (ring.head > 64 && ring.head * 2 >= ring.chunks.length) {
			ring.chunks = ring.chunks.slice(ring.head);
			ring.head = 0;
		}
	}
}

function sliceStreamRing(ring: StreamRing, offset: number): string {
	if (offset >= ring.length || ring.head >= ring.chunks.length) return "";
	let skip = Math.max(0, offset);
	const parts: string[] = [];
	for (let i = ring.head; i < ring.chunks.length; i++) {
		const chunk = ring.chunks[i]!;
		const start = i === ring.head ? ring.headOffset : 0;
		const avail = chunk.length - start;
		if (skip >= avail) {
			skip -= avail;
			continue;
		}
		const from = start + skip;
		skip = 0;
		parts.push(from === 0 ? chunk : chunk.slice(from));
	}
	return parts.length === 1 ? parts[0]! : parts.join("");
}

interface BgEntry {
	id: string;
	command: string;
	/** Short human-readable command label shown beside the bg_XXXX id. */
	label: string;
	startedAt: number;
	endedAt: number | null;
	running: boolean;
	/** kill() requested. Set once; the close handler still owns the running=false
	 * transition so a poll between kill() and close never sees the spawn-error-like
	 * {running:false, exitCode:null}. Also serves as the re-kill guard. */
	killed: boolean;
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	/** Last OUTPUT_CAP_BYTES of each stream (front dropped when over cap). */
	stdoutRing: StreamRing;
	stderrRing: StreamRing;
	/** Total chars EVER written to each stream, including bytes dropped by the
	 * cap. Cursors returned to callers are absolute offsets into this total, so a
	 * >cap chatty process still shows new output on incremental polls (a cursor
	 * into the retained window is derived by subtracting the dropped prefix). */
	stdoutTotal: number;
	stderrTotal: number;
	/** Reference kept for kill(). null after spawn error. */
	proc: ReturnType<typeof spawn> | null;
	/** Pending SIGTERM→SIGKILL escalation timer; cleared when the process closes. */
	killTimer: ReturnType<typeof setTimeout> | null;
	/** Exit listener fired for this entry (once-guard: error+close can both run). */
	notified: boolean;
	waiters?: Set<() => void>;
	outputWaiters?: Set<() => void>;
}

// ── Singleton registry ─────────────────────────────────────────────────────

const registry = new Map<string, BgEntry>();

/**
 * Short human-readable label for a background command, e.g. "bun test" or
 * "sleep 20". Shown beside the opaque bg_XXXX id so the operator can tell
 * processes apart at a glance.
 */
export function backgroundLabel(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	return flat.length > 42 ? `${flat.slice(0, 41)}…` : flat;
}

/** Label of a registered background process, or undefined when unknown. */
export function backgroundLabelFor(id: string): string | undefined {
	return registry.get(id)?.label || undefined;
}

let _counter = 0;
function nextId(): string {
	// Short, human-readable: "bg_" + base-36 monotonic counter padded to 4 chars.
	return "bg_" + (_counter++).toString(36).padStart(4, "0");
}

// ── Helper: cap a string buffer at the retained-window limit ────────────────
// OUTPUT_CAP_BYTES is a UTF-16 code-unit budget (String.length), not literal
// bytes; for process output (mostly ASCII) the two are within a small factor
// and this only bounds retained memory. The one correctness trap is the tail
// cut: slicing at a fixed index can start the retained window on a LOW
// surrogate, orphaning it into U+FFFD. Step forward one unit in that case so
// the retained tail begins on a whole code point.
export function capBuffer(existing: string, chunk: string): string {
	if (chunk.length > OUTPUT_CAP_BYTES) {
		let start = chunk.length - OUTPUT_CAP_BYTES;
		const code = chunk.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start += 1;
		return chunk.slice(start);
	}
	if (existing.length + chunk.length <= OUTPUT_CAP_BYTES) {
		return existing + chunk;
	}
	const combined = existing + chunk;
	// Retain the tail, newest output is most useful.
	let start = combined.length - OUTPUT_CAP_BYTES;
	const code = combined.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1; // don't start on a low surrogate
	return combined.slice(start);
}

/** Append `chunk` to one stream: bump the absolute total, then cap the retained
 * window. Keeping the total lets getOutput emit absolute cursors that stay valid
 * after the window's front is dropped. */
function append(entry: BgEntry, stream: "stdout" | "stderr", chunk: string): void {
	if (!chunk) return;
	if (stream === "stdout") {
		entry.stdoutTotal += chunk.length;
		appendStreamRing(entry.stdoutRing, chunk);
	} else {
		entry.stderrTotal += chunk.length;
		appendStreamRing(entry.stderrRing, chunk);
	}
	if (entry.outputWaiters?.size) {
		for (const wake of entry.outputWaiters) wake();
	}
}

// ── Exit notification ──────────────────────────────────────────────────────

const EXIT_INLINE_STREAM_CAP = 2_000;

export interface BgExitInfo {
	id: string;
	command: string;
	label?: string;
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	durationMs: number;
	/** Tail of final stdout (bounded to EXIT_INLINE_STREAM_CAP) for reactive delivery. */
	stdout?: string;
	/** Tail of final stderr (bounded to EXIT_INLINE_STREAM_CAP) for reactive delivery. */
	stderr?: string;
	/** True when stdout or stderr exceeded the inline delivery cap. */
	outputTruncated?: boolean;
}

// Single subscriber, wired by the interactive entrypoint: when a
// background process finishes, the harness re-engages the model instead of
// leaving the result to a lucky BashOutput poll. Exceptions are swallowed so
// a listener bug can never break stream/exit handling.
let exitListener: ((info: BgExitInfo) => void) | null = null;

export function setBackgroundExitListener(
	fn: ((info: BgExitInfo) => void) | null,
): void {
	exitListener = fn;
}

/** Wait without polling or replacing the TUI's exit subscriber. */
export function waitForBackground(
	id: string,
	ms: number,
	signals: (AbortSignal | undefined)[],
	wakeOnOutput: boolean,
): Promise<void> {
	const entry = registry.get(id);
	if (!entry?.running || ms <= 0 || signals.some(signal => signal?.aborted)) return Promise.resolve();
	return new Promise(resolve => {
		const wake = () => {
			clearTimeout(timer);
			entry.waiters?.delete(wake);
			entry.outputWaiters?.delete(wake);
			for (const signal of signals) signal?.removeEventListener("abort", wake);
			resolve();
		};
		const timer = setTimeout(wake, ms);
		(entry.waiters ??= new Set()).add(wake);
		if (wakeOnOutput) (entry.outputWaiters ??= new Set()).add(wake);
		for (const signal of signals) signal?.addEventListener("abort", wake, { once: true });
	});
}

function notifyExit(entry: BgEntry): void {
	if (entry.waiters?.size) {
		for (const wake of entry.waiters) wake();
	}
	if (entry.notified || !exitListener) return;
	entry.notified = true;
	const outLen = entry.stdoutRing.length;
	const errLen = entry.stderrRing.length;
	const outTrunc = outLen > EXIT_INLINE_STREAM_CAP;
	const errTrunc = errLen > EXIT_INLINE_STREAM_CAP;
	const stdout = outTrunc
		? sliceStreamRing(entry.stdoutRing, outLen - EXIT_INLINE_STREAM_CAP)
		: sliceStreamRing(entry.stdoutRing, 0);
	const stderr = errTrunc
		? sliceStreamRing(entry.stderrRing, errLen - EXIT_INLINE_STREAM_CAP)
		: sliceStreamRing(entry.stderrRing, 0);
	try {
		exitListener({
			id: entry.id,
			command: entry.command,
			label: entry.label,
			exitCode: entry.exitCode,
			exitSignal: entry.exitSignal,
			durationMs: (entry.endedAt ?? Date.now()) - entry.startedAt,
			stdout,
			stderr,
			outputTruncated: outTrunc || errTrunc,
		});
	} catch {
		/* listener must never break exit handling */
	}
}

// ── Public API ─────────────────────────────────────────────────────────────

export interface SpawnResult {
	id: string;
}

export interface GetOutputResult {
	ok: boolean;
	running: boolean;
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	/** New read positions; the tool encodes these into the opaque `since` cursor. */
	stdoutCursor: number;
	stderrCursor: number;
	elapsedMs?: number;
}

export interface ListEntry {
	id: string;
	command: string;
	label: string;
	running: boolean;
	exitCode: number | null;
}

/**
 * Spawn `command` through a shell in the background.
 * Returns immediately with a short id; output accumulates async.
 */
/** Allocate and register a fresh entry, pruning finished entries at the cap.
 *  Shared by spawnBackground (new process) and adoptBackground (an already-
 *  running one handed off mid-flight). */
function createEntry(command: string): BgEntry {
	const id = nextId();
	const entry: BgEntry = {
		id,
		command,
		label: backgroundLabel(command),
		startedAt: Date.now(),
		endedAt: null,
		running: true,
		killed: false,
		exitCode: null,
		exitSignal: null,
		stdoutRing: createStreamRing(),
		stderrRing: createStreamRing(),
		stdoutTotal: 0,
		stderrTotal: 0,
		proc: null,
		killTimer: null,
		notified: false,
	};
	// Bound the registry: when at the cap, drop the oldest FINISHED entries
	// (Map preserves insertion order). Running processes are never pruned.
	if (registry.size >= MAX_BG_PROCESSES) {
		for (const [k, e] of registry) {
			if (registry.size < MAX_BG_PROCESSES) break;
			if (!e.running) registry.delete(k);
		}
	}
	registry.set(id, entry);
	return entry;
}

/** Attach the entry to `proc` and wire its stdout/stderr/error/close handling.
 *  Shared by spawnBackground and adoptBackground; the caller owns spawning
 *  (or already spawned) `proc`. */
function wireProcess(entry: BgEntry, proc: ReturnType<typeof spawn>): void {
	entry.proc = proc;

	// Decode with StringDecoder so a multi-byte UTF-8 char split across two data
	// chunks is not mangled into replacement characters (a bare chunk.toString()
	// decodes each chunk independently and corrupts the boundary).
	const outDec = new StringDecoder("utf8");
	const errDec = new StringDecoder("utf8");

	proc.stdout?.on("data", (chunk: Buffer) => {
		append(entry, "stdout", outDec.write(chunk));
	});
	proc.stderr?.on("data", (chunk: Buffer) => {
		append(entry, "stderr", errDec.write(chunk));
	});

	proc.on("error", (err: Error) => {
		append(entry, "stderr", `\nprocess error: ${err.message}`);
		entry.running = false;
		entry.endedAt = Date.now();
		notifyExit(entry);
	});

	proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
		// Flush any bytes the decoders held back at the boundary of the final chunk.
		const outTail = outDec.end();
		const errTail = errDec.end();
		if (outTail) append(entry, "stdout", outTail);
		if (errTail) append(entry, "stderr", errTail);
		// The process is gone: cancel any pending SIGKILL escalation so it can never
		// land on a recycled PID/group.
		if (entry.killTimer) {
			clearTimeout(entry.killTimer);
			entry.killTimer = null;
		}
		entry.exitCode = code;
		entry.exitSignal = signal;
		entry.running = false;
		entry.endedAt = Date.now();
		notifyExit(entry);
	});
}

/**
 * Hand an ALREADY-RUNNING process (spawned by the foreground Bash runner) to
 * the background registry, so it keeps running after the foreground tool call
 * returns. `seedStdout`/`seedStderr` are whatever the foreground runner had
 * already captured (and any bytes its own StringDecoder held back, already
 * flushed) before handing off; they seed the entry so output isn't lost, and
 * the totals they imply so later cursors (BashOutput `since`) stay consistent.
 */
export function adoptBackground(
	command: string,
	proc: ReturnType<typeof spawn>,
	seed: { stdout: string; stderr: string },
): SpawnResult {
	const entry = createEntry(command);
	if (seed.stdout) append(entry, "stdout", seed.stdout);
	if (seed.stderr) append(entry, "stderr", seed.stderr);
	wireProcess(entry, proc);
	return { id: entry.id };
}

export function spawnBackground(
	command: string,
	opts: {
		cwd: string;
		env: Record<string, string>;
		shell?: string;
		sandbox?: SandboxSpec;
	},
): SpawnResult {
	const entry = createEntry(command);

	let proc: ReturnType<typeof spawn>;
	try {
		// Match bash.ts: spawn through shell -c; merge caller env on top of
		// process.env so PATH etc. are inherited.
		// `exec 2>&1` merges the command's stderr into stdout at the OS level so
		// background output is captured interleaved in execution order, the same
		// merged-fd model as the foreground runner (bash.ts). Separate pipes lose
		// the cross-stream order (e.g. an error line printed between two stdout
		// lines). A pre-exec shell error (e.g. a syntax error) is reported before
		// `exec` runs, so it still lands on the separate stderr pipe; `exec` with
		// only redirections does not replace the shell.
		const script = posixShellScript(command);
		// When a sandbox is wired, run the background command confined too (no bypass
		// via run_in_background). The wrapper is the group leader, so the negative-PID
		// group kill below still reaches the whole tree.
		const spawned = opts.sandbox
			? opts.sandbox.wrap(script, opts.cwd)
			: opts.shell
				? { file: opts.shell, args: ["-c", script] }
				: resolveShellCommand(command);
		proc = spawn(spawned.file, spawned.args, {
			cwd: opts.cwd,
			env: { ...process.env, ...opts.env },
			stdio: ["ignore", "pipe", "pipe"],
			// Own process group (group leader) so kill() can signal the WHOLE tree
			// (the shell AND its children) via a negative-PID kill, otherwise
			// children like `node server.js` orphan when only the shell is killed.
			detached: process.platform !== "win32",
			windowsHide: true,
		});
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		entry.running = false;
		entry.endedAt = Date.now();
		entry.exitCode = null;
		append(entry, "stderr", `spawn error: ${msg}`);
		notifyExit(entry);
		return { id: entry.id };
	}

	wireProcess(entry, proc);
	return { id: entry.id };
}

/**
 * Return output accumulated since byte offset `since` (default 0).
 * Returns null if `id` is unknown.
 */
export function getOutput(
	id: string,
	opts?: { sinceStdout?: number; sinceStderr?: number },
): GetOutputResult | null {
	const entry = registry.get(id);
	if (!entry) return null;

	const sinceStdout = opts?.sinceStdout ?? 0;
	const sinceStderr = opts?.sinceStderr ?? 0;

	// Independent per-stream cursors, expressed as ABSOLUTE offsets into the total
	// bytes ever written (not into the retained window). A single shared cursor
	// (max of the two stream lengths) skipped the shorter stream's later output
	// once the other raced ahead; each stream now advances on its own total.
	//
	// The retained window holds only the last OUTPUT_CAP_BYTES, so its front is
	// dropped once a stream exceeds the cap. `dropped` is how many leading chars
	// are no longer in the window; subtracting it maps an absolute cursor to a
	// window offset. Without this, once a chatty (>cap) process filled the window,
	// `sinceX >= window.length` made every incremental poll return "" and the model
	// stopped seeing new output. Clamped at 0: a cursor pointing into already-
	// dropped data yields the whole current window rather than a negative slice.
	const droppedOut = entry.stdoutTotal - entry.stdoutRing.length;
	const droppedErr = entry.stderrTotal - entry.stderrRing.length;
	return {
		ok: true,
		running: entry.running,
		exitCode: entry.exitCode,
		exitSignal: entry.exitSignal,
		stdout: sliceStreamRing(entry.stdoutRing, Math.max(0, sinceStdout - droppedOut)),
		stderr: sliceStreamRing(entry.stderrRing, Math.max(0, sinceStderr - droppedErr)),
		stdoutCursor: entry.stdoutTotal,
		stderrCursor: entry.stderrTotal,
		elapsedMs: Math.max(0, (entry.endedAt ?? Date.now()) - entry.startedAt),
	};
}

/**
 * Send `signal` (default SIGTERM) to the process.
 * Returns false if the id is unknown or the process is already dead.
 */
export function kill(
	id: string,
	signal: NodeJS.Signals = "SIGTERM",
): boolean {
	const entry = registry.get(id);
	if (!entry || !entry.running || entry.killed || !entry.proc) return false;

	// Mark the kill intent; the close handler owns the running=false / endedAt
	// transition. A poll between here and close then still sees {running:true}
	// (being killed) rather than a spawn-error-like {running:false, exitCode:null}.
	// `killed` also guards a double-kill (the next call returns false above).
	entry.killed = true;
	const pid = entry.proc.pid;
	const proc = entry.proc;
	const sendSignal = (sig: NodeJS.Signals): void => {
		try {
			const windowsKill = pid && resolveProcessTreeKill(pid);
			if (windowsKill) {
				spawn(windowsKill.file, windowsKill.args, {
					stdio: "ignore",
					windowsHide: true,
				}).unref();
				return;
			}
			// Kill the entire process group (negative PID) so the shell's children die
			// too; fall back to a direct kill if the group signal fails.
			if (process.platform !== "win32" && pid !== undefined) {
				try {
					process.kill(-pid, sig);
				} catch {
					proc.kill(sig);
				}
			} else {
				proc.kill(sig);
			}
		} catch {
			// process may have already exited between the running check and kill()
		}
	};
	sendSignal(signal);
	// Escalate to SIGKILL if a graceful signal is ignored (matches foreground bash
	// and the hook/MCP runners). The close handler clears this timer the instant
	// the process actually exits, so SIGKILL never reaches a recycled PID.
	if (signal !== "SIGKILL" && entry.killTimer === null) {
		entry.killTimer = setTimeout(() => {
			entry.killTimer = null;
			if (entry.running) sendSignal("SIGKILL");
		}, KILL_GRACE_MS);
	}
	return true;
}

/** List all registered background processes (live and finished). */
export function listBackground(): ListEntry[] {
	return Array.from(registry.values()).map((e) => ({
		id: e.id,
		command: e.command,
		label: e.label,
		running: e.running,
		exitCode: e.exitCode,
	}));
}

/** Kill every still-running background process (whole process groups) with
 *  SIGKILL. Background jobs are detached into their own groups, so when the
 *  CLI itself is told to stop (the desktop's Stop, Ctrl-C, SIGTERM) nothing
 *  else reaches them: without this a backgrounded loop outlived its run.
 *  Synchronous so it can run from a signal handler right before exit. */
export function killAllBackground(): number {
	let killed = 0;
	for (const entry of registry.values()) {
		if (!entry.running || entry.killed || !entry.proc) continue;
		if (kill(entry.id, "SIGKILL")) killed++;
	}
	return killed;
}
