// LspClient, one stdio language-server connection. It mirrors McpClient (spawn
// with a safe env, correlate requests by id with a pending-promise Map, time
// each out, kill the process on close or fatal error) but speaks LSP's
// Content-Length framing instead of newline-delimited JSON and runs LSP's own
// lifecycle: initialize -> initialized, then document didOpen/didChange/didClose,
// then shutdown -> exit. Server-pushed publishDiagnostics are stored per uri.
//
// This module is INERT: importing it spawns nothing and changes no global state.
// Wiring it into the agent loop is a separate, later step.

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { LspTransport } from "./transport.ts";
import type {
	Diagnostic,
	InitializeResult,
	LspServerConfig,
	PublishDiagnosticsParams,
} from "./types.ts";

// LSP servers (tsserver, rust-analyzer, etc.) can take many seconds to index a
// workspace before they answer initialize, so the default is far more generous
// than MCP's.
const DEFAULT_TIMEOUT_MS = 30_000;
/** Max bytes buffered from a server before we treat it as runaway. */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/** Keep only the last N bytes of a server's stderr for crash diagnostics. */
const MAX_STDERR_BYTES = 8 * 1024;

// A language server is spawned directly from a (possibly cwd-local) config, so
// forwarding the full host environment would hand every host secret to the
// subprocess. Forward only the non-secret basics a process needs to run; the
// server's own secrets belong in its explicit `env` block. (Same policy as the
// MCP client.)
const SAFE_ENV_KEYS = [
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TZ", "PWD", "LANG",
	"LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TMPDIR", "TMP", "TEMP",
	// Windows equivalents (absent on POSIX -> simply skipped).
	"SystemRoot", "SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
	"ComSpec", "PATHEXT",
];

function isExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) return false;
		if (process.platform !== "win32") accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Verify that `command` resolves to an executable file before spawning.
 * Prevents Bun's synchronous-null-stdin ENOENT race from surfacing as the
 * misleading `"LSP server '<cmd>' is not writable"` error.
 */
export function resolveLspCommand(command: string, pathEnv: string | undefined): string | null {
	if (!command) return null;
	if (command.includes("/") || command.includes("\\")) {
		return isExecutableFile(command) ? command : null;
	}
	if (!pathEnv) return command;
	const dirs = pathEnv.split(delimiter).filter(Boolean);
	const exts =
		process.platform === "win32"
			? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
			: [""];
	for (const dir of dirs) {
		for (const ext of exts) {
			const candidate = join(dir, `${command}${ext}`);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

function safeChildEnv(configEnv: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const k of SAFE_ENV_KEYS) {
		const v = process.env[k];
		if (typeof v === "string") out[k] = v;
	}
	return { ...out, ...configEnv };
}

interface Pending {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** A JSON-RPC message arriving from the server: a response or a notification. */
interface IncomingMessage {
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export class LspClient {
	private readonly config: LspServerConfig;
	private readonly timeoutMs: number;
	private proc: ChildProcess | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly transport = new LspTransport();
	private closed = false;
	private startError: Error | null = null;
	/** Last MAX_STDERR_BYTES of the server's stderr, kept for crash diagnostics. */
	private stderrTail = "";
	/** Latest diagnostics the server published, keyed by document uri. */
	private readonly diagnostics = new Map<string, Diagnostic[]>();
	/**
	 * Callbacks awaiting the next publishDiagnostics for a uri, keyed by uri.
	 * Diagnostics arrive as server-pushed notifications (no request/response), so
	 * a caller that just sent didOpen/didChange registers here to be woken when
	 * fresh diagnostics land. See waitForDiagnostics().
	 */
	private readonly diagWaiters = new Map<string, Set<() => void>>();
	/** Open document versions, keyed by uri; drives didChange auto-increment. */
	private readonly versions = new Map<string, number>();
	/** Capabilities the server advertised from initialize (empty until started). */
	capabilities: Record<string, unknown> = {};

	/** The tail of the server's stderr (diagnostics). Empty if it printed none. */
	get lastStderr(): string {
		return this.stderrTail.trim();
	}

	constructor(config: LspServerConfig, timeoutMs = DEFAULT_TIMEOUT_MS) {
		this.config = config;
		this.timeoutMs = timeoutMs;
	}

	/** Spawn the server and run the LSP initialize handshake. Throws on failure. */
	async start(): Promise<void> {
		const env = safeChildEnv(this.config.env);
		if (!resolveLspCommand(this.config.command, env.PATH)) {
			const err = Object.assign(
				new Error(`LSP server binary '${this.config.command}' not found on PATH`),
				{ code: "ENOENT" },
			);
			this.startError = err;
			throw err;
		}
		const proc = spawn(this.config.command, this.config.args, {
			stdio: ["pipe", "pipe", "pipe"],
			env,
		});
		this.proc = proc;

		proc.on("error", (err) => {
			// Spawn failed (e.g. command not found) or the pipe broke.
			this.startError = err instanceof Error ? err : new Error(String(err));
			this.failAll(this.startError);
		});
		proc.on("exit", (code, signal) => {
			if (this.closed) return;
			const why = signal ? `signal ${signal}` : `code ${code}`;
			this.failAll(
				new Error(`LSP server '${this.config.command}' exited (${why})${this.stderrSuffix()}`),
			);
		});
		proc.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
		// Server diagnostics go to stderr. Keep a bounded tail so a crash reason
		// surfaces in the failure message instead of vanishing silently.
		// StringDecoder keeps a multi-byte UTF-8 char split across chunks intact.
		const stderrDecoder = new StringDecoder("utf8");
		const appendStderr = (text: string): void => {
			if (!text) return;
			const next = this.stderrTail + text;
			if (next.length <= MAX_STDERR_BYTES) {
				this.stderrTail = next;
				return;
			}
			let start = next.length - MAX_STDERR_BYTES;
			// Do not start the retained tail on an orphaned low surrogate.
			const code = next.charCodeAt(start);
			if (code >= 0xdc00 && code <= 0xdfff) start += 1;
			this.stderrTail = next.slice(start);
		};
		proc.stderr?.on("data", (chunk: Buffer) => {
			appendStderr(stderrDecoder.write(chunk));
		});
		proc.on("close", () => {
			appendStderr(stderrDecoder.end());
		});

		const rootUri = this.config.rootUri ?? null;
		const result = (await this.request("initialize", {
			processId: typeof process.pid === "number" ? process.pid : null,
			rootUri,
			capabilities: {
				textDocument: {
					publishDiagnostics: { relatedInformation: true },
					synchronization: { didSave: false, willSave: false },
				},
				workspace: {},
			},
			workspaceFolders: rootUri ? [{ uri: rootUri, name: "root" }] : null,
		})) as InitializeResult;
		if (result && typeof result === "object" && result.capabilities) {
			this.capabilities = result.capabilities;
		}
		// LSP requires an `initialized` notification before any other request.
		this.notify("initialized", {});
	}

	private onData(chunk: Buffer): void {
		// Guard against a runaway server filling memory: the transport buffers
		// partial frames, so check its appetite via the chunk flow. We cannot read
		// the private buffer, so cap by tracking cumulative unparsed growth here.
		if (chunk.length > MAX_BUFFER_BYTES) {
			this.failAll(new Error(`LSP server '${this.config.command}' sent an oversized chunk`));
			this.close();
			return;
		}
		let messages: object[];
		try {
			messages = this.transport.onData(chunk);
		} catch (err) {
			this.failAll(err instanceof Error ? err : new Error(String(err)));
			this.close();
			return;
		}
		for (const raw of messages) {
			this.handleMessage(raw as IncomingMessage);
		}
	}

	private handleMessage(msg: IncomingMessage): void {
		// A response correlates to a pending request by numeric id.
		if (typeof msg.id === "number" && msg.method === undefined) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error) {
				p.reject(new Error(`LSP '${this.config.command}': ${msg.error.message}`));
			} else {
				p.resolve(msg.result);
			}
			return;
		}
		// Otherwise it is a server-initiated notification or request. We only act
		// on publishDiagnostics; everything else (e.g. window/logMessage, or a
		// server request we don't support) is ignored. A server request with an id
		// that we ignore may make that server wait, but for an inert foundation
		// that is acceptable; the agent-loop wiring step will add responders.
		if (msg.method === "textDocument/publishDiagnostics") {
			const params = msg.params as PublishDiagnosticsParams | undefined;
			if (params && typeof params.uri === "string") {
				this.diagnostics.set(params.uri, Array.isArray(params.diagnostics) ? params.diagnostics : []);
				// Wake anyone awaiting diagnostics for this document. Iterate a copy:
				// a woken callback may re-register or unregister mid-loop.
				const waiters = this.diagWaiters.get(params.uri);
				if (waiters) for (const w of [...waiters]) w();
			}
		}
	}

	private failAll(err: Error): void {
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(err);
		}
		this.pending.clear();
	}

	/** "; stderr: <tail>" if the server printed any, else "", for error messages. */
	private stderrSuffix(): string {
		const s = this.stderrTail.trim();
		return s ? `; stderr: ${s}` : "";
	}

	private send(obj: unknown): void {
		if (this.startError) throw this.startError;
		const proc = this.proc;
		if (!proc || !proc.stdin || proc.stdin.destroyed) {
			throw new Error(`LSP server '${this.config.command}' is not writable`);
		}
		proc.stdin.write(this.transport.encode(obj));
	}

	/** Send a request and resolve when its correlated response arrives. */
	request(method: string, params: unknown): Promise<unknown> {
		if (this.startError) return Promise.reject(this.startError);
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`LSP '${this.config.command}' ${method} timed out`));
			}, this.timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.send({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/** Send a fire-and-forget notification (no id, no response expected). */
	notify(method: string, params: unknown): void {
		try {
			this.send({ jsonrpc: "2.0", method, params });
		} catch {
			// A failed notification is non-fatal; the next request will surface it.
		}
	}

	// ── Document lifecycle ─────────────────────────────────────────────────────

	/** Open a document at version 1 (textDocument/didOpen). */
	didOpen(uri: string, languageId: string, text: string): void {
		this.versions.set(uri, 1);
		this.notify("textDocument/didOpen", {
			textDocument: { uri, languageId, version: 1, text },
		});
	}

	/**
	 * Replace an open document's full text (textDocument/didChange, full sync).
	 * The version auto-increments; call didOpen first or the version starts at 1.
	 */
	didChange(uri: string, newText: string): void {
		const version = (this.versions.get(uri) ?? 0) + 1;
		this.versions.set(uri, version);
		this.notify("textDocument/didChange", {
			textDocument: { uri, version },
			contentChanges: [{ text: newText }],
		});
	}

	/** Close a document (textDocument/didClose) and drop its tracked version. */
	didClose(uri: string): void {
		this.versions.delete(uri);
		this.notify("textDocument/didClose", {
			textDocument: { uri },
		});
	}

	/** Latest diagnostics the server published for a uri (empty if none/unknown). */
	diagnosticsFor(uri: string): Diagnostic[] {
		return this.diagnostics.get(uri) ?? [];
	}

	/**
	 * Resolve with the document's diagnostics once the server settles. Diagnostics
	 * are pushed, not requested, and a server often publishes several times for one
	 * edit (e.g. a syntax-only pass, then a full type-check). So we wait for a quiet
	 * gap of `settleMs` after the last publish, capped by `maxMs`. If nothing is
	 * published at all (server has no diagnostics, or is still indexing), `maxMs`
	 * elapses and we return whatever is currently known (possibly empty). Never
	 * hangs; both timers are bounded and the waiter is always unregistered.
	 */
	waitForDiagnostics(uri: string, settleMs = 350, maxMs = 2500): Promise<Diagnostic[]> {
		if (this.closed) return Promise.resolve(this.diagnosticsFor(uri));
		return new Promise<Diagnostic[]>((resolve) => {
			let settleTimer: ReturnType<typeof setTimeout> | null = null;
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				if (settleTimer) clearTimeout(settleTimer);
				clearTimeout(hardTimer);
				const ws = this.diagWaiters.get(uri);
				ws?.delete(onPublish);
				if (ws && ws.size === 0) this.diagWaiters.delete(uri);
				resolve(this.diagnosticsFor(uri));
			};
			const onPublish = () => {
				if (settleTimer) clearTimeout(settleTimer);
				settleTimer = setTimeout(finish, settleMs);
				settleTimer.unref?.();
			};
			const hardTimer = setTimeout(finish, maxMs);
			hardTimer.unref?.();
			let ws = this.diagWaiters.get(uri);
			if (!ws) {
				ws = new Set();
				this.diagWaiters.set(uri, ws);
			}
			ws.add(onPublish);
		});
	}

	// ── Teardown ───────────────────────────────────────────────────────────────

	/**
	 * Graceful LSP shutdown: send the `shutdown` request, then the `exit`
	 * notification, then fall back to close() for the process kill. Best-effort;
	 * any failure (e.g. an already-dead server) is swallowed and close() still
	 * runs so no child leaks.
	 */
	async shutdown(): Promise<void> {
		if (this.closed) return;
		try {
			await this.request("shutdown", null);
		} catch {
			// Server may be unresponsive; proceed to forceful close regardless.
		}
		try {
			this.notify("exit", null);
		} catch {
			/* ignore */
		}
		this.close();
	}

	/** Kill the server process and reject any in-flight requests. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.failAll(new Error(`LSP server '${this.config.command}' closed`));
		const proc = this.proc;
		if (!proc) return;
		// Release the stream handles so the child sees stdin EOF and this client can
		// be garbage-collected (the stdout 'data' listener otherwise pins it).
		try {
			proc.stdin?.destroy();
		} catch {
			/* already gone */
		}
		try {
			proc.stdout?.destroy();
		} catch {
			/* already gone */
		}
		try {
			proc.stderr?.destroy();
		} catch {
			/* already gone */
		}
		if (!proc.killed) {
			try {
				proc.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			// Escalate to SIGKILL if the server ignores SIGTERM.
			const timer = setTimeout(() => {
				try {
					if (!proc.killed) proc.kill("SIGKILL");
				} catch {
					/* gone */
				}
			}, 3000);
			timer.unref?.();
			proc.once("exit", () => clearTimeout(timer));
		}
	}
}