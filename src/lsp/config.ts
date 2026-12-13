// Language-server configuration. User-global/built-in servers are operator
// configuration; project <cwd>/.lsp.json is repository content and may point at
// arbitrary executables, so it is ignored unless explicitly trusted.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { LspServerConfig } from "./types.ts";

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_SERVERS = 256;
const MAX_ARGS = 512;
const MAX_ENV = 512;
const MAX_FIELD_CHARS = 16 * 1024;

const LANGUAGE_IDS: Record<string, string> = {
	".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
	".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
	".rs": "rust", ".py": "python", ".go": "go", ".rb": "ruby", ".java": "java",
	".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp",
	".cs": "csharp", ".php": "php", ".lua": "lua", ".json": "json", ".jsonc": "jsonc",
	".css": "css", ".scss": "scss", ".html": "html", ".vue": "vue", ".svelte": "svelte",
	".md": "markdown", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".sh": "shellscript",
};

export function languageIdForPath(absPath: string): string {
	return LANGUAGE_IDS[extname(absPath).toLowerCase()] ?? "plaintext";
}

function parseLspFile(file: string): LspServerConfig[] {
	if (!existsSync(file)) return [];
	let raw: unknown;
	try {
		const text = readFileSync(file, "utf8");
		if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) return [];
		raw = JSON.parse(text) as unknown;
	} catch {
		return [];
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const servers = (raw as { lspServers?: unknown }).lspServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
	const out: LspServerConfig[] = [];
	for (const [name, def] of Object.entries(servers as Record<string, unknown>).slice(0, MAX_SERVERS)) {
		if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
		if (!def || typeof def !== "object" || Array.isArray(def)) continue;
		const d = def as Record<string, unknown>;
		if (
			typeof d.command !== "string" || !d.command || d.command.length > MAX_FIELD_CHARS ||
			/[\r\n\0]/.test(d.command)
		) continue;
		const rawArgs = d.args ?? [];
		if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS) continue;
		const args = rawArgs.map(String);
		if (args.some((arg) => arg.length > MAX_FIELD_CHARS || arg.includes("\0"))) continue;
		const env: Record<string, string> = {};
		if (d.env !== undefined) {
			if (!d.env || typeof d.env !== "object" || Array.isArray(d.env)) continue;
			const entries = Object.entries(d.env as Record<string, unknown>);
			if (entries.length > MAX_ENV) continue;
			let bad = false;
			for (const [key, value] of entries) {
				const text = String(value);
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || text.length > MAX_FIELD_CHARS || text.includes("\0")) {
					bad = true;
					break;
				}
				env[key] = text;
			}
			if (bad) continue;
		}
		const extensions: string[] = [];
		if (Array.isArray(d.extensions)) {
			for (const item of (d.extensions as unknown[]).slice(0, 256)) {
				const value = String(item).trim().toLowerCase();
				if (!value || value.length > 64 || /[\0/\\]/.test(value)) continue;
				extensions.push(value.startsWith(".") ? value : `.${value}`);
			}
		}
		if (extensions.length === 0) continue;
		out.push({ name, command: d.command, args, env, extensions: [...new Set(extensions)] });
	}
	return out;
}

export function loadLspServers(
	cwd: string,
	home: string = homedir(),
): LspServerConfig[] {
	const global = parseLspFile(join(home, ".lsp.json"));
	const svelka = parseLspFile(join(home, ".svelka", "lsp.json"));
	const trustProject =
		process.env.SVELKA_TRUST_PROJECT_SETTINGS === "1" ||
		process.env.SVELKA_TRUST_PROJECT_LSP === "1";
	const project = trustProject ? parseLspFile(join(cwd, ".lsp.json")) : [];
	const byName = new Map<string, LspServerConfig>();
	for (const server of global) byName.set(server.name as string, server);
	for (const server of svelka) byName.set(server.name as string, server);
	for (const server of project) byName.set(server.name as string, server);
	return Array.from(byName.values());
}

export const DEFAULT_LSP_SERVERS: LspServerConfig[] = [
	{ name: "typescript", command: "typescript-language-server", args: ["--stdio"], env: {}, extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] },
	{ name: "pyright", command: "pyright-langserver", args: ["--stdio"], env: {}, extensions: [".py", ".pyi"] },
	{ name: "rust-analyzer", command: "rust-analyzer", args: [], env: {}, extensions: [".rs"] },
	{ name: "gopls", command: "gopls", args: [], env: {}, extensions: [".go"] },
	{ name: "clangd", command: "clangd", args: [], env: {}, extensions: [".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".hh"] },
];

export function withDefaultServers(explicit: LspServerConfig[]): LspServerConfig[] {
	const have = new Set(explicit.map((server) => server.name));
	return [...explicit, ...DEFAULT_LSP_SERVERS.filter((server) => !have.has(server.name))];
}
