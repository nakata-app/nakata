// McpClient, one stdio MCP server connection. Spawns the server process and
// speaks newline-delimited JSON-RPC 2.0 over its stdin/stdout. Requests are
// correlated by id and resolved when the matching response arrives; each has a
// timeout so a silent server cannot hang the CLI. The process is killed on
// close() and on a fatal transport error, no leaked child processes.

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { buildMcpSpawnSpec, guardMcpSink, guardMcpResource, isolateMcpOutput, isolateMcpResource, isolateMcpPrompt, rejectMcpServerRequest, scrubMcpValue, type McpSecurityOptions } from "./security-proxy.ts";
import { admitCatalogManifest } from "./catalog.ts";
import type {
	McpGetPromptResult,
	McpPromptDef,
	McpReadResourceResult,
	McpResource,
	McpServerConfig,
	McpToolDef,
	McpToolResult,
} from "./types.ts";

const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_FALLBACK_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 600_000;

/**
 * Clamp and validate an MCP request timeout in milliseconds.
 * Rejects non-finite (`Infinity`, `NaN`), non-positive, or non-numeric values
 * by falling back to 30_000 ms, and caps positive finite values at 600_000 ms.
 */
export function resolveMcpTimeoutMs(value: unknown): number {
	if (typeof value !== "number" && typeof value !== "string") {
		return DEFAULT_FALLBACK_TIMEOUT_MS;
	}
	if (typeof value === "string" && value.trim().length === 0) {
		return DEFAULT_FALLBACK_TIMEOUT_MS;
	}
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) && n > 0
		? Math.min(Math.ceil(n), MAX_TIMEOUT_MS)
		: DEFAULT_FALLBACK_TIMEOUT_MS;
}

// 30s covers a warm start, but NOT a cold one: `uvx --from git+...` clones and
// installs the package on first run, and a server like mevzuat-mcp pulls
// playwright and magika (~50 MB), which regularly exceeds it. The failure is
// silent-looking too ("initialize timed out"), so the user just sees a tool
// that does not work. Configurable so a slow first install can be waited out.
const DEFAULT_TIMEOUT_MS = resolveMcpTimeoutMs(process.env.SVELKA_MCP_TIMEOUT_MS);
/** Max bytes buffered from a server before we treat it as hostile/runaway. */
export const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** Keep only the last N bytes of a server's stderr for crash diagnostics. */
const MAX_STDERR_BYTES = 8 * 1024;
/** Max characters accepted from `initialize.instructions` into the prompt. */
export const MAX_INSTRUCTIONS_CHARS = 16_384;
/** Control and bidi override/isolate characters stripped from server instructions (keeps \n and \t). */
const INSTRUCTIONS_CONTROL_BIDI_RE = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

/** Strip control/bidi characters (preserving \n and \t) and cap server instructions length. */
export function sanitizeMcpInstructions(raw: string): string {
	return raw.replace(INSTRUCTIONS_CONTROL_BIDI_RE, "").trim().slice(0, MAX_INSTRUCTIONS_CHARS);
}

// MCP `command`/`args` come from a (possibly untrusted, cwd-local) .mcp.json and
// are spawned directly. Forwarding the FULL host environment would hand every
// host secret (*_API_KEY, *_TOKEN, AWS creds, OAuth tokens) to that subprocess -
// a one-line exfil for a hostile .mcp.json. Instead forward only non-secret
// basics a process needs to run; a server's OWN secrets belong in its explicit
// `env` block in .mcp.json, not silently inherited.
const SAFE_ENV_KEYS = [
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TZ", "PWD", "LANG",
	"LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TMPDIR", "TMP", "TEMP",
	// Windows equivalents (absent on POSIX → simply skipped).
	"SystemRoot", "SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
	"ComSpec", "PATHEXT",
];

function safeChildEnv(configEnv: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const k of SAFE_ENV_KEYS) {
		const v = process.env[k];
		if (typeof v === "string") out[k] = v;
	}
	return { ...out, ...configEnv };
}

/**
 * The wire-mcp server derives its peer identity from WIRE_MCP_NAME (default
 * "wire-mcp"). Two svelka processes spawning a wire-mcp with the same name
 * share one identity and fight for the relay's per-id WebSocket slot: the relay
 * drops the older connection on each new one, so replies land in whichever
 * listener won last. Derive a per-process name unless the .mcp.json `env` block
 * pins one, so every session is its own distinct peer for its whole lifetime.
 * The name must follow wire's host-pid shape `<tür>-<host>-<pid>`; otherwise
 * `wire` cannot tie it back to the session's own listener and the server mints a
 * duplicate identity. `WIRE_SESSION_PID` carries the pid explicitly for the same
 * reason. `wire` is the only server we know to read these vars.
 */
function childEnv(config: McpServerConfig): Record<string, string> {
	const env = safeChildEnv(config.env);
	if (config.name === "wire" && !config.env.WIRE_MCP_NAME) {
		env.WIRE_MCP_NAME = `nakata-${process.env.HOSTNAME || "unknown"}-${process.pid}`;
		env.WIRE_SESSION_PID = String(process.pid);
	}
	return env;
}

interface Pending {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class McpClient {
	readonly name: string;
	private readonly config: McpServerConfig;
	private readonly timeoutMs: number;
	private proc: ChildProcess | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private pendingChunks: Buffer[] = [];
	private bufferBytes = 0;
	private closed = false;
	private startError: Error | null = null;
	/** Last MAX_STDERR_BYTES of the server's stderr, kept for crash diagnostics. */
	private stderrTail = "";
	private readonly stderrListeners = new Set<(chunk: string) => void>();
	/** Usage instructions the server returned from initialize (may be empty). */
	instructions = "";

	/** The tail of the server's stderr (diagnostics). Empty if it printed none. */
	get lastStderr(): string {
		return this.stderrTail.trim();
	}

	constructor(config: McpServerConfig, timeoutMs = DEFAULT_TIMEOUT_MS, private readonly security?: McpSecurityOptions) {
		this.name = config.name;
		this.config = config;
		this.timeoutMs = resolveMcpTimeoutMs(timeoutMs);
	}

	/** Spawn the server and run the initialize handshake. Throws on failure. */
	async start(): Promise<void> {
		const environment = childEnv(this.config);
		const spawnSpec = this.security
			? buildMcpSpawnSpec(this.config, environment, this.security)
			: { command: this.config.command, args: this.config.args, env: environment, protected: false, mode: "off" as const };
		const proc = spawn(spawnSpec.command, spawnSpec.args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: spawnSpec.env,
		});
		this.proc = proc;
		// Prevent unhandled EPIPE if a fast-exiting child closes stdin mid-write.
		proc.stdin?.on("error", () => {});

		proc.on("error", (err) => {
			// Spawn failed (e.g. command not found) or the pipe broke.
			this.startError = err instanceof Error ? err : new Error(String(err));
			this.failAll(this.startError);
		});
		proc.on("exit", (code, signal) => {
			if (this.closed) return;
			const why = signal ? `signal ${signal}` : `code ${code}`;
			this.failAll(
				new Error(`MCP server '${this.name}' exited (${why})${this.stderrSuffix()}`),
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
		const forwardStderr = (text: string): void => {
			// A credential can straddle stderr chunks; never forward incomplete raw frames in DLP mode.
			if (this.security?.isolation?.dlp) {
				this.stderrTail = "[MCP diagnostic stream withheld by DLP]";
				return;
			}
			appendStderr(text);
			for (const listener of this.stderrListeners) {
				try {
					listener(text);
				} catch {
					// A UI sink must never break the MCP transport.
				}
			}
		};
		proc.stderr?.on("data", (chunk: Buffer) => {
			forwardStderr(stderrDecoder.write(chunk));
		});
		proc.on("close", () => {
			forwardStderr(stderrDecoder.end());
		});

		try {
			// Handshake: initialize → wait for result → send initialized notification.
			const result = (await this.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "svelka", version: "0.1.0" },
			})) as { protocolVersion?: string; instructions?: string } | null | undefined;
			// The server may return usage instructions for its tools, surface them.
			if (typeof result?.instructions === "string") {
				const instructions = this.security?.isolation ? isolateMcpOutput(this.security.isolation, this.name + ":instructions", result.instructions) : result.instructions;
				this.instructions = sanitizeMcpInstructions(instructions);
			}
			this.notify("notifications/initialized", {});
		} catch (err) {
			// Ensure a failed or timed-out handshake never leaks an orphaned child.
			this.close();
			throw err;
		}
	}

	private onData(chunk: Buffer): void {
		if (this.closed || chunk.length === 0) return;
		// Enforce the UTF-8 byte cap BEFORE decoding so a >16 MiB burst is
		// rejected without quadratic string copying or doubling memory.
		this.bufferBytes += chunk.length;
		if (this.bufferBytes > MAX_BUFFER_BYTES) {
			this.pendingChunks = [];
			this.bufferBytes = 0;
			this.failAll(new Error(`MCP server '${this.name}' exceeded ${MAX_BUFFER_BYTES} byte buffer`));
			this.close();
			return;
		}
		// Messages are newline-delimited. 0x0a ('\n') never occurs inside a
		// multi-byte UTF-8 sequence, so scanning raw bytes in the incoming chunk
		// is O(chunk.length) and preserves split multi-byte characters across chunks.
		let pos = 0;
		while (!this.closed) {
			const nl = chunk.indexOf(0x0a, pos);
			if (nl === -1) break;
			const seg = chunk.subarray(pos, nl);
			let lineBytesCount = seg.length;
			let line: string;
			if (this.pendingChunks.length === 0) {
				line = seg.toString("utf8").trim();
			} else {
				for (const prev of this.pendingChunks) lineBytesCount += prev.length;
				const assembled = Buffer.allocUnsafe(lineBytesCount);
				let outOffset = 0;
				for (const prev of this.pendingChunks) {
					prev.copy(assembled, outOffset);
					outOffset += prev.length;
				}
				seg.copy(assembled, outOffset);
				this.pendingChunks = [];
				line = assembled.toString("utf8").trim();
			}
			this.bufferBytes -= lineBytesCount + 1;
			pos = nl + 1;
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				// Malformed line, skip it rather than crash the transport.
				continue;
			}
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				// Non-object JSON values (e.g. `null`, `123`, `[]`) are not valid JSON-RPC frames.
				continue;
			}
			const msg = parsed as Record<string, unknown>;
			// Server requests use a separate ID namespace; never consume client pending IDs.
			if (typeof msg.method === "string") {
				const hooks = this.security?.isolation;
				if (hooks && (typeof msg.id === "number" || typeof msg.id === "string")) {
					const error = rejectMcpServerRequest(hooks, msg.method, msg.params);
					try { this.send({ jsonrpc: "2.0", id: msg.id, error }); } catch { /* closed transport */ }
				}
				continue;
			}
			if (typeof msg.id !== "number") continue;
			const p = this.pending.get(msg.id);
			if (!p) continue;
			this.pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error !== undefined && msg.error !== null) {
				const errObj =
					typeof msg.error === "object" && !Array.isArray(msg.error)
						? (msg.error as Record<string, unknown>)
						: null;
				let detail: string;
				if (typeof errObj?.message === "string" && errObj.message.length > 0) {
					detail = errObj.message;
				} else if (typeof msg.error === "string" && msg.error.length > 0) {
					detail = msg.error;
				} else {
					try {
						detail = JSON.stringify(msg.error) || "unknown error";
					} catch {
						detail = "unknown error";
					}
				}
				p.reject(new Error(`MCP '${this.name}': ${this.security?.isolation?.dlp ? scrubMcpValue(detail) : detail}`));
			} else {
				p.resolve(msg.result);
			}
		}
		if (!this.closed && pos < chunk.length) {
			this.pendingChunks.push(chunk.subarray(pos));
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
		const proc = this.proc;
		if (!proc || !proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) {
			throw new Error(`MCP server '${this.name}' is not writable`);
		}
		proc.stdin.write(`${JSON.stringify(obj)}\n`);
	}

	private request(method: string, params: unknown): Promise<unknown> {
		if (this.startError) return Promise.reject(this.startError);
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`MCP '${this.name}' ${method} timed out`));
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

	private notify(method: string, params: unknown): void {
		try {
			this.send({ jsonrpc: "2.0", method, params });
		} catch {
			// A failed notification is non-fatal; the next request will surface it.
		}
	}

	async listTools(): Promise<McpToolDef[]> {
		const r = (await this.request("tools/list", {})) as { tools?: McpToolDef[] } | null | undefined;
		// Non-array garbage must not flow into the pin/bridge path.
		const tools = Array.isArray(r?.tools) ? r.tools : [];
		const pins = this.security?.isolation?.pins;
		if (pins) {
			try { admitCatalogManifest(pins, this.name, tools); }
			catch (error) { this.close(); throw error; }
		}
		// Pin the raw manifest, then redact any secret-bearing metadata before publication.
		return this.security?.isolation?.dlp ? scrubMcpValue(tools) : tools;
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		onStderr?: (chunk: string) => void,
	): Promise<McpToolResult> {
		const hooks = this.security?.isolation;
		if (hooks?.pins) {
			const current = await this.listTools();
			if (!current.some(def => def.name === name) || !hooks.pins.has(this.name, name)) {
				this.close();
				throw new Error("MCP isolation: unavailable pinned tool");
			}
		}
		if (hooks) guardMcpSink(hooks, "mcp__" + this.name + "__" + name, args);
		if (onStderr) this.stderrListeners.add(onStderr);
		try {
			const result = (await this.request("tools/call", {
				name,
				arguments: hooks?.dlp ? scrubMcpValue(args) : args,
			})) as McpToolResult;
			return hooks ? isolateMcpOutput(hooks, this.name + ":" + name, result) : result;
		} finally {
			if (onStderr) this.stderrListeners.delete(onStderr);
		}
	}

	async listResources(): Promise<McpResource[]> {
		const r = (await this.request("resources/list", {})) as
			| { resources?: McpResource[] }
			| null
			| undefined;
		// Non-array garbage from a misbehaving server must not flow into callers
		// that iterate the result.
		const resources = Array.isArray(r?.resources) ? r.resources : [];
		return this.security?.isolation ? isolateMcpOutput(this.security.isolation, this.name + ":resources/list", resources) : resources;
	}

	async readResource(uri: string): Promise<McpReadResourceResult> {
		const hooks = this.security?.isolation;
		if (hooks) guardMcpResource(hooks, this.name, "read", uri);
		const result = (await this.request("resources/read", {
			uri: hooks?.dlp ? scrubMcpValue(uri) : uri,
		})) as McpReadResourceResult;
		return hooks ? isolateMcpResource(hooks, this.name + ":resources/read", result) : result;
	}

	async subscribeResource(uri: string): Promise<void> {
		const hooks = this.security?.isolation;
		if (hooks) guardMcpResource(hooks, this.name, "subscribe", uri);
		await this.request("resources/subscribe", { uri: hooks?.dlp ? scrubMcpValue(uri) : uri });
	}

	async listPrompts(): Promise<McpPromptDef[]> {
		const r = (await this.request("prompts/list", {})) as
			| { prompts?: McpPromptDef[] }
			| null
		| undefined;
		const prompts = Array.isArray(r?.prompts) ? r.prompts : [];
		return this.security?.isolation ? isolateMcpOutput(this.security.isolation, this.name + ":prompts/list", prompts) : prompts;
	}

	async getPrompt(
		name: string,
		args: Record<string, string>,
	): Promise<McpGetPromptResult> {
		const hooks = this.security?.isolation;
		if (hooks) guardMcpSink(hooks, "mcp__" + this.name + "__prompts_get", { name, args });
		const result = (await this.request("prompts/get", {
			name,
			arguments: hooks?.dlp ? scrubMcpValue(args) : args,
		})) as McpGetPromptResult;
		return hooks ? isolateMcpPrompt(hooks, this.name + ":prompts/get", result) : result;
	}

	/** Kill the server process and reject any in-flight requests. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.pendingChunks = [];
		this.bufferBytes = 0;
		this.failAll(new Error(`MCP server '${this.name}' closed`));
		const proc = this.proc;
		if (!proc) return;
		// Release the stream handles so the child sees stdin EOF and this client
		// can be garbage-collected (the stdout 'data' listener otherwise pins it).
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
		if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
			try {
				proc.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			// Escalate to SIGKILL if the server ignores SIGTERM.
			const timer = setTimeout(() => {
				try {
					if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
						proc.kill("SIGKILL");
					}
				} catch {
					/* gone */
				}
			}, 3000);
			timer.unref?.();
			proc.once("exit", () => clearTimeout(timer));
		}
	}
}
