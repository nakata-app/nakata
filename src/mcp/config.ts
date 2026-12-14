// MCP server configuration. Global user configs may preserve their historical
// eager/lazy choice; project <cwd>/.mcp.json is repository content and is
// therefore forced lazy unless the operator explicitly trusts it.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { findExecutable } from "../utils/executable.ts";
import type { McpServerConfig } from "./types.ts";

const MAX_MCP_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_SERVERS = 256;
const MAX_ARGS = 512;
const MAX_ENV = 512;
const MAX_FIELD_CHARS = 16 * 1024;
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidServerName(name: string): boolean {
	return (
		typeof name === "string" &&
		SERVER_NAME_RE.test(name) &&
		!name.includes("__") &&
		!RESERVED_OBJECT_KEYS.has(name)
	);
}

function isValidEnvKey(key: string): boolean {
	return ENV_KEY_RE.test(key) && !RESERVED_OBJECT_KEYS.has(key);
}

type ReadRegularFileResult =
	| { ok: true; text: string }
	| { ok: false; reason: "missing" | "non_regular" | "too_large" | "io_error"; error?: string };

function readRegularMcpFile(file: string): ReadRegularFileResult {
	let lstat: ReturnType<typeof lstatSync>;
	try {
		lstat = lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: false, reason: "missing" };
		}
		return {
			ok: false,
			reason: "io_error",
			error: error instanceof Error ? error.message : String(error),
		};
	}
	if (lstat.isSymbolicLink() || !lstat.isFile()) {
		return { ok: false, reason: "non_regular" };
	}
	if (lstat.size > MAX_MCP_CONFIG_BYTES) {
		return { ok: false, reason: "too_large" };
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = openSync(file, openFlags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { ok: false, reason: "missing" };
		if (code === "ELOOP") return { ok: false, reason: "non_regular" };
		return {
			ok: false,
			reason: "io_error",
			error: error instanceof Error ? error.message : String(error),
		};
	}

	try {
		const fstat = fstatSync(fd);
		if (!fstat.isFile()) return { ok: false, reason: "non_regular" };
		if (fstat.size > MAX_MCP_CONFIG_BYTES) return { ok: false, reason: "too_large" };

		const chunkSize = Math.min(Math.max(fstat.size || 4096, 4096), 64 * 1024);
		const buf = Buffer.allocUnsafe(chunkSize);
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		while (true) {
			const bytesRead = readSync(fd, buf, 0, buf.length, totalBytes);
			if (bytesRead === 0) break;
			totalBytes += bytesRead;
			if (totalBytes > MAX_MCP_CONFIG_BYTES) {
				return { ok: false, reason: "too_large" };
			}
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
		}
		return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
	} catch (error) {
		return {
			ok: false,
			reason: "io_error",
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close errors after read completion.
		}
	}
}

function assertWritableTargetPath(
	path: string,
): { ok: true; exists: boolean } | { ok: false; error: string } {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return { ok: false, error: ".mcp.json must be a regular non-symlink file" };
		}
		return { ok: true, exists: true };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: true, exists: false };
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function parseMcpFile(file: string): McpServerConfig[] {
	const read = readRegularMcpFile(file);
	if (!read.ok) return [];
	let raw: unknown;
	try {
		raw = JSON.parse(read.text) as unknown;
	} catch {
		return [];
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const servers = (raw as { mcpServers?: unknown }).mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
	const entries = Object.entries(servers as Record<string, unknown>).slice(0, MAX_SERVERS);
	const out: McpServerConfig[] = [];
	for (const [name, def] of entries) {
		if (!isValidServerName(name)) continue;
		if (!def || typeof def !== "object" || Array.isArray(def)) continue;
		const d = def as Record<string, unknown>;
		if (d.type !== undefined && d.type !== "stdio") continue;
		if (
			typeof d.command !== "string" ||
			!d.command ||
			d.command.length > MAX_FIELD_CHARS ||
			/[\r\n\0]/.test(d.command)
		) {
			continue;
		}
		const rawArgs = d.args ?? [];
		if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS) continue;
		const args = rawArgs.map(String);
		if (args.some((arg) => arg.length > MAX_FIELD_CHARS || arg.includes("\0"))) continue;
		const env: Record<string, string> = Object.create(null);
		if (d.env !== undefined) {
			if (!d.env || typeof d.env !== "object" || Array.isArray(d.env)) continue;
			const envEntries = Object.entries(d.env as Record<string, unknown>);
			if (envEntries.length > MAX_ENV) continue;
			let bad = false;
			for (const [key, value] of envEntries) {
				const text = String(value);
				if (!isValidEnvKey(key) || text.length > MAX_FIELD_CHARS || text.includes("\0")) {
					bad = true;
					break;
				}
				env[key] = text;
			}
			if (bad) continue;
		}
		const tools = Array.isArray(d.tools)
			? (d.tools as unknown[]).slice(0, 10_000).map(String).filter((tool) => tool.length <= 512)
			: undefined;
		out.push({
			name,
			command: d.command,
			args,
			env,
			...(tools !== undefined ? { tools } : {}),
			...(d.lazy === true ? { lazy: true } : {}),
			// This declaration is never trusted for permission grading; ToolRegistry
			// forces all mcp__ tools to write-grade. Preserve it only for compatibility.
			...(d.readOnly === true ? { readOnly: true } : {}),
		});
	}
	return out;
}

export function applyMcpLazyOverride(
	servers: McpServerConfig[],
	env: NodeJS.ProcessEnv = process.env,
): McpServerConfig[] {
	const raw = (env.SVELKA_MCP_LAZY ?? "").trim().toLowerCase();
	if (!raw) return servers;
	if (raw === "1" || raw === "true" || raw === "all") {
		return servers.map((server) => ({ ...server, lazy: true }));
	}
	if (raw === "0" || raw === "false" || raw === "off") {
		return servers.map(({ lazy: _drop, ...rest }) => rest);
	}
	return servers;
}

/**
 * Interactive TUI startup must not be gated by external MCP subprocesses.
 * A single eager server can spend one timeout in initialize and then additional
 * timeouts in tools/list or prompts/list before the first frame is rendered.
 * Default those servers to deferred for an actual TTY TUI and let EnableMcp
 * connect them after the UI is alive. Explicit SVELKA_MCP_LAZY always wins;
 * headless/print invocations keep their historical eager behaviour.
 */
export function defaultMcpLazyForInteractiveTui(options: {
	env?: NodeJS.ProcessEnv;
	argv?: string[];
	stdinIsTTY?: boolean;
	stdoutIsTTY?: boolean;
} = {}): boolean {
	const env = options.env ?? process.env;
	if ((env.SVELKA_MCP_LAZY ?? "").trim() !== "") return false;
	const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
	const stdoutIsTTY = options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
	if (!stdinIsTTY || !stdoutIsTTY) return false;
	const argv = options.argv ?? process.argv;
	const args = argv.slice(2);
	if (args.some((arg) => arg === "-p" || arg === "--print" || arg === "-h" || arg === "--help")) {
		return false;
	}
	if (["workbench", "login", "logout", "acp"].includes(args[0] ?? "")) return false;
	return true;
}

function finalizeMcpServers(
	servers: McpServerConfig[],
	untrustedProjectNames: ReadonlySet<string> = new Set(),
): McpServerConfig[] {
	const configured = applyMcpLazyOverride(servers);
	const interactiveLazy = defaultMcpLazyForInteractiveTui();
	if (!interactiveLazy && untrustedProjectNames.size === 0) return configured;
	return configured.map((server) =>
		interactiveLazy || untrustedProjectNames.has(server.name)
			? { ...server, lazy: true }
			: server,
	);
}

export function loadMcpServers(
	cwd: string,
	home: string = process.env.SVELKA_MCP_HOME ?? homedir(),
): McpServerConfig[] {
	if (process.env.SVELKA_PROFILE) {
		return finalizeMcpServers(parseMcpFile(join(home, ".svelka", "mcp.json")));
	}
	const global = parseMcpFile(join(home, ".mcp.json"));
	const claude = parseMcpFile(join(home, ".claude", "mcp.json"));
	// The actual global MCP registry lives under the top-level
	// `mcpServers` key of ~/.claude.json, not ~/.claude/mcp.json. Same file
	// shape, parseMcpFile already ignores every unrelated key in that file.
	const claudeGlobal = parseMcpFile(join(home, ".claude.json"));
	const svelka = parseMcpFile(join(home, ".svelka", "mcp.json"));
	const trustProject = process.env.SVELKA_TRUST_PROJECT_MCP === "1";
	// When cwd === home and project MCP is untrusted, <cwd>/.mcp.json is the
	// exact same file already loaded into `global` and every entry would be skipped.
	const project =
		!trustProject && resolve(cwd) === resolve(home)
			? []
			: parseMcpFile(join(cwd, ".mcp.json"));
	const byName = new Map<string, McpServerConfig>();
	for (const server of global) byName.set(server.name, server);
	for (const server of claude) byName.set(server.name, server);
	for (const server of claudeGlobal) byName.set(server.name, server);
	for (const server of svelka) byName.set(server.name, server);
	const untrustedProjectNames = new Set<string>();
	for (const server of project) {
		if (!trustProject) {
			if (byName.has(server.name)) continue;
			byName.set(server.name, { ...server, lazy: true });
			untrustedProjectNames.add(server.name);
		} else {
			byName.set(server.name, server);
		}
	}
	return finalizeMcpServers(Array.from(byName.values()), untrustedProjectNames);
}

export function addMcpServer(
	cwd: string,
	entry: {
		name: string;
		command: string;
		args: string[];
		env?: Record<string, string>;
		tools?: string[];
		readOnly?: boolean;
	},
): { ok: true; path: string; replaced: boolean } | { ok: false; error: string } {
	if (!isValidServerName(entry.name)) {
		return { ok: false, error: `invalid server name: ${entry.name}` };
	}
	if (
		typeof entry.command !== "string" ||
		!entry.command ||
		entry.command.length > MAX_FIELD_CHARS ||
		/[\r\n\0]/.test(entry.command) ||
		!Array.isArray(entry.args) ||
		entry.args.length > MAX_ARGS ||
		entry.args.some((arg) => typeof arg !== "string" || arg.length > MAX_FIELD_CHARS || arg.includes("\0"))
	) {
		return { ok: false, error: "invalid MCP command/args" };
	}
	const sanitizedEnv: Record<string, string> = Object.create(null);
	if (entry.env !== undefined) {
		if (!entry.env || typeof entry.env !== "object" || Array.isArray(entry.env)) {
			return { ok: false, error: "invalid MCP env" };
		}
		const envEntries = Object.entries(entry.env);
		if (envEntries.length > MAX_ENV) {
			return { ok: false, error: "invalid MCP env" };
		}
		for (const [key, value] of envEntries) {
			if (
				!isValidEnvKey(key) ||
				typeof value !== "string" ||
				value.length > MAX_FIELD_CHARS ||
				value.includes("\0")
			) {
				return { ok: false, error: `invalid MCP env entry: ${key}` };
			}
			sanitizedEnv[key] = value;
		}
	}
	if (
		entry.tools !== undefined &&
		(!Array.isArray(entry.tools) ||
			entry.tools.length > 10_000 ||
			entry.tools.some((tool) => typeof tool !== "string" || tool.length > 512 || tool.includes("\0")))
	) {
		return { ok: false, error: "invalid MCP tool allowlist" };
	}
	const path = join(cwd, ".mcp.json");
	const preRead = assertWritableTargetPath(path);
	if (!preRead.ok) return preRead;

	let root: Record<string, unknown> = Object.create(null);
	if (preRead.exists) {
		const read = readRegularMcpFile(path);
		if (!read.ok) {
			if (read.reason === "non_regular") {
				return { ok: false, error: ".mcp.json must be a regular non-symlink file" };
			}
			if (read.reason === "too_large") {
				return { ok: false, error: ".mcp.json is too large" };
			}
			if (read.reason !== "missing") {
				return { ok: false, error: read.error ?? ".mcp.json could not be read" };
			}
		} else {
			try {
				const parsed = JSON.parse(read.text) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					return { ok: false, error: ".mcp.json root must be an object" };
				}
				const cleanRoot: Record<string, unknown> = Object.create(null);
				for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
					if (RESERVED_OBJECT_KEYS.has(k)) continue;
					cleanRoot[k] = v;
				}
				root = cleanRoot;
			} catch {
				return { ok: false, error: ".mcp.json exists but is not valid JSON" };
			}
		}
	}
	const existingServers =
		root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
			? (root.mcpServers as Record<string, unknown>)
			: {};
	const servers: Record<string, unknown> = Object.create(null);
	for (const [k, v] of Object.entries(existingServers)) {
		if (RESERVED_OBJECT_KEYS.has(k)) continue;
		servers[k] = v;
	}
	const replaced = Object.hasOwn(servers, entry.name);
	let args = entry.args;
	if (entry.name === "playwright" && !args.includes("--output-dir")) {
		args = [...args, "--output-dir", join(homedir(), ".svelka", "mcp-playwright-output")];
	}
	servers[entry.name] = {
		type: "stdio",
		command: entry.command,
		args,
		env: sanitizedEnv,
		lazy: true,
		...(entry.tools !== undefined ? { tools: [...entry.tools] } : {}),
		...(entry.readOnly ? { readOnly: true } : {}),
	};
	root.mcpServers = servers;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const preWrite = assertWritableTargetPath(path);
		if (!preWrite.ok) return preWrite;
		atomicWriteFile(path, `${JSON.stringify(root, null, 2)}\n`);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true, path, replaced };
}

export function hasRuntime(cmd: string): boolean {
	return findExecutable(cmd) !== null;
}
