// LspManager, owns every configured language-server connection and turns "a file
// was just edited" into "here are its diagnostics". It mirrors McpManager's
// ownership/lifecycle shape but differs in two ways that matter:
//
//   1. Lazy start. A server is spawned only when a file matching its extensions
//      is first edited, not eagerly at startup. Editing only .md files never
//      spawns tsserver. A server that fails to start is remembered as failed so
//      we don't pay the spawn cost again on every subsequent edit.
//
//   2. Push-based result. LSP diagnostics are server-pushed notifications, not a
//      request/response. After didOpen/didChange we wait (bounded) for the server
//      to settle, then format whatever it published. See LspClient.waitForDiagnostics.
//
// No `.lsp.json` → no servers → diagnostics() returns null immediately and the
// edit path is unchanged.

import { readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { LspClient } from "./client.ts";
import { languageIdForPath, loadLspServers, withDefaultServers } from "./config.ts";
import {
	type Diagnostic,
	DiagnosticSeverity,
	type DocumentSymbol,
	type Hover,
	type Location,
	type LocationLink,
	type LspServerConfig,
	type Range,
	type SymbolInformation,
	SymbolKind,
} from "./types.ts";
import { pathToUri, uriToPath } from "./uri.ts";

/** The navigation queries the LSP tool can issue. */
export type LspNavAction =
	| "definition"
	| "references"
	| "hover"
	| "documentSymbol"
	| "workspaceSymbol";

/** Max diagnostics rendered into one tool result, newest-severity first. */
const MAX_DIAGNOSTICS = 20;
/** Max navigation results (locations / top-level symbols) rendered per query. */
const MAX_NAV_RESULTS = 50;
/** A freshly-opened doc gets this long to be indexed before the first query. */
const NAV_WARMUP_MS = 600;
// First edit for a server: the server is still indexing the workspace, so wait
// longer. Subsequent edits answer fast because the index is warm.
const FIRST_SETTLE_MS = 700;
const FIRST_MAX_MS = 8000;
const NEXT_SETTLE_MS = 350;
const NEXT_MAX_MS = 2500;

export class LspManager {
	private readonly cwd: string;
	private readonly rootUri: string;
	/** Lazily-started clients, keyed by server name. */
	private readonly clients = new Map<string, LspClient>();
	/** In-flight starts, keyed by server name, so concurrent edits share one spawn. */
	private readonly starting = new Map<string, Promise<LspClient | null>>();
	/** Server names whose start() failed; never retried this session. */
	private readonly failed = new Set<string>();
	/** Server names that have answered (or timed out on) their first diagnostics. */
	private readonly warmed = new Set<string>();
	/** Docs already didOpen'd, keyed `${server}\0${uri}`; drives didOpen vs didChange. */
	private readonly opened = new Set<string>();
	/** extension (lowercase, with dot) → server config. */
	private readonly byExt = new Map<string, LspServerConfig>();
	/** Built-in default server names that were not explicitly configured by the user. */
	private readonly defaultOnly = new Set<string>();
	private configs: LspServerConfig[] = [];
	private started = false;
	private log: (msg: string) => void = () => {};

	constructor(cwd: string) {
		this.cwd = cwd;
		this.rootUri = pathToUri(cwd.endsWith("/") ? cwd : `${cwd}/`);
	}

	/**
	 * Load configs and build the extension routing table. Spawns nothing.
	 * `configsOverride` bypasses `.lsp.json` discovery (injectable for hermetic
	 * tests, same spirit as loadMcpServers' `home` param).
	 */
	start(
		log: (msg: string) => void = () => {},
		configsOverride?: LspServerConfig[],
	): void {
		if (this.started) return;
		this.started = true;
		this.log = log;
		// configsOverride bypasses defaults too (hermetic tests drive an exact set).
		// Otherwise the user's .lsp.json servers are augmented with the built-in
		// defaults, unless SVELKA_LSP_NO_DEFAULTS opts out.
		if (configsOverride) {
			this.configs = configsOverride;
		} else {
			const explicit = loadLspServers(this.cwd);
			const explicitNames = new Set(explicit.map((s) => s.name as string));
			this.configs = process.env.SVELKA_LSP_NO_DEFAULTS ? explicit : withDefaultServers(explicit);
			for (const cfg of this.configs) {
				const name = cfg.name as string;
				if (!explicitNames.has(name)) this.defaultOnly.add(name);
			}
		}
		for (const cfg of this.configs) {
			for (const ext of cfg.extensions ?? []) {
				// First config wins a contested extension (stable, like MCP dedup).
				if (!this.byExt.has(ext)) this.byExt.set(ext, cfg);
			}
		}
	}

	/** True if any language server is configured (gates the ToolContext hook). */
	hasServers(): boolean {
		return this.configs.length > 0;
	}

	/**
	 * Diagnostics for a file after it was written, as a formatted block for the
	 * model, or null when there is nothing to say (no server for this language,
	 * the server is down, or it reported no errors/warnings). Never throws.
	 */
	async diagnostics(absPath: string, newText: string): Promise<string | null> {
		if (!this.started) return null;
		const cfg = this.byExt.get(extname(absPath).toLowerCase());
		if (!cfg || !cfg.name) return null;

		const client = await this.clientFor(cfg);
		if (!client) return null;

		const uri = pathToUri(absPath);
		const key = `${cfg.name}\0${uri}`;
		try {
			if (this.opened.has(key)) {
				client.didChange(uri, newText);
			} else {
				client.didOpen(uri, languageIdForPath(absPath), newText);
				this.opened.add(key);
			}
		} catch {
			// Server died between the start check and the write; treat as no result.
			return null;
		}

		const first = !this.warmed.has(cfg.name);
		this.warmed.add(cfg.name);
		const diags = await client.waitForDiagnostics(
			uri,
			first ? FIRST_SETTLE_MS : NEXT_SETTLE_MS,
			first ? FIRST_MAX_MS : NEXT_MAX_MS,
		);
		return this.format(absPath, cfg.name, diags);
	}

	/**
	 * Answer a navigation query (definition / references / hover / documentSymbol /
	 * workspaceSymbol) as a formatted block for the model or a plain "no result"
	 * line. Reads the file from disk and syncs it to the server (didOpen/didChange)
	 * so the query sees current content. `line`/`character` are ZERO-based (LSP
	 * convention); the tool converts the model's 1-based input. workspaceSymbol is
	 * positionless: `absPath` only selects the language server and `query` is the
	 * name to search project-wide. Never throws.
	 */
	async navigate(
		action: LspNavAction,
		absPath: string,
		line: number,
		character: number,
		query?: string,
	): Promise<string> {
		if (!this.started) return "LSP is not active.";
		const cfg = this.byExt.get(extname(absPath).toLowerCase());
		if (!cfg || !cfg.name) {
			return `No language server is configured for ${extname(absPath) || "this file type"}.`;
		}
		const client = await this.clientFor(cfg);
		if (!client) return `Language server '${cfg.name}' is unavailable (failed to start).`;

		let text: string;
		try {
			text = readFileSync(absPath, "utf8");
		} catch (err) {
			return `Could not read ${absPath}: ${err instanceof Error ? err.message : String(err)}`;
		}

		const uri = pathToUri(absPath);
		const key = `${cfg.name}\0${uri}`;
		try {
			if (this.opened.has(key)) {
				client.didChange(uri, text);
			} else {
				client.didOpen(uri, languageIdForPath(absPath), text);
				this.opened.add(key);
			}
		} catch {
			return `Language server '${cfg.name}' is not responding.`;
		}

		// A cold server is still indexing right after the first didOpen; give it a
		// brief warmup so the first query is not answered against an empty index.
		if (!this.warmed.has(cfg.name)) {
			this.warmed.add(cfg.name);
			await new Promise((r) => setTimeout(r, NAV_WARMUP_MS));
		}

		const position = { line: Math.max(0, line), character: Math.max(0, character) };
		const td = { uri };
		try {
			switch (action) {
				case "definition":
					return this.formatLocations(
						await client.request("textDocument/definition", { textDocument: td, position }),
						"definition",
					);
				case "references":
					return this.formatLocations(
						await client.request("textDocument/references", {
							textDocument: td,
							position,
							context: { includeDeclaration: true },
						}),
						"references",
					);
				case "hover":
					return this.formatHover(await client.request("textDocument/hover", { textDocument: td, position }));
				case "documentSymbol":
					return this.formatSymbols(await client.request("textDocument/documentSymbol", { textDocument: td }));
				case "workspaceSymbol":
					return this.formatWorkspaceSymbols(
						await client.request("workspace/symbol", { query: query ?? "" }),
					);
			}
		} catch (err) {
			return `LSP ${action} failed: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	/** "<relpath>:<line>:<col>" (1-based) for a uri + range, relative to cwd. */
	private loc(uri: string, range: Range): string {
		const p = uriToPath(uri);
		const rel = relative(this.cwd, p) || p;
		return `${rel}:${range.start.line + 1}:${range.start.character + 1}`;
	}

	/** definition/references answer: a Location, Location[], or LocationLink[]. */
	private formatLocations(res: unknown, kind: "definition" | "references"): string {
		const arr: unknown[] = Array.isArray(res) ? res : res ? [res] : [];
		const lines: string[] = [];
		for (const item of arr.slice(0, MAX_NAV_RESULTS)) {
			const o = item as Partial<Location> & Partial<LocationLink>;
			const uri = o.uri ?? o.targetUri;
			const range = o.range ?? o.targetRange;
			if (typeof uri === "string" && range) lines.push("  " + this.loc(uri, range));
		}
		if (lines.length === 0) return `No ${kind} found.`;
		const more = arr.length > MAX_NAV_RESULTS ? `\n  ... and ${arr.length - MAX_NAV_RESULTS} more` : "";
		return `<${kind} count="${arr.length}">\n${lines.join("\n")}${more}\n</${kind}>`;
	}

	/** hover answer: contents may be a string, a {value}, or an array of those. */
	private formatHover(res: unknown): string {
		const h = res as Hover | null;
		if (!h || h.contents == null) return "No hover information.";
		const c = h.contents;
		let text = "";
		if (typeof c === "string") text = c;
		else if (Array.isArray(c)) text = c.map((x) => (typeof x === "string" ? x : (x?.value ?? ""))).join("\n");
		else if (typeof c === "object" && "value" in c) text = (c as { value: string }).value;
		text = text.replace(/\n{3,}/g, "\n\n").trim();
		return text ? `<hover>\n${text}\n</hover>` : "No hover information.";
	}

	/** documentSymbol answer: hierarchical DocumentSymbol[] or flat SymbolInformation[]. */
	private formatSymbols(res: unknown): string {
		const arr = Array.isArray(res) ? res : [];
		if (arr.length === 0) return "No symbols found.";
		const out: string[] = [];
		const kindName = (k: number): string => SymbolKind[k] ?? "Symbol";
		const walk = (sym: DocumentSymbol & SymbolInformation, depth: number): void => {
			const range = sym.range ?? sym.location?.range;
			const at = range ? ` :${range.start.line + 1}` : "";
			out.push(`  ${"  ".repeat(depth)}${kindName(sym.kind)} ${sym.name}${at}`);
			if (Array.isArray(sym.children)) {
				for (const c of sym.children) walk(c as DocumentSymbol & SymbolInformation, depth + 1);
			}
		};
		for (const s of arr.slice(0, MAX_NAV_RESULTS)) walk(s as DocumentSymbol & SymbolInformation, 0);
		const more = arr.length > MAX_NAV_RESULTS ? `\n  ... and ${arr.length - MAX_NAV_RESULTS} more` : "";
		return `<documentSymbol count="${arr.length}">\n${out.join("\n")}${more}\n</documentSymbol>`;
	}

	/** workspaceSymbol answer: flat SymbolInformation[] (name, kind, location)
	 *  matched project-wide, each rendered with its kind and "<file>:<line>:<col>". */
	private formatWorkspaceSymbols(res: unknown): string {
		const arr = Array.isArray(res) ? res : [];
		if (arr.length === 0) return "No symbols found.";
		const kindName = (k: number): string => SymbolKind[k] ?? "Symbol";
		const lines: string[] = [];
		for (const item of arr.slice(0, MAX_NAV_RESULTS)) {
			const s = item as SymbolInformation;
			const uri = s.location?.uri;
			const range = s.location?.range;
			const at = typeof uri === "string" && range ? `  ${this.loc(uri, range)}` : "";
			const container = s.containerName ? ` (${s.containerName})` : "";
			lines.push(`  ${kindName(s.kind)} ${s.name}${container}${at}`);
		}
		const more = arr.length > MAX_NAV_RESULTS ? `\n  ... and ${arr.length - MAX_NAV_RESULTS} more` : "";
		return `<workspaceSymbol count="${arr.length}">\n${lines.join("\n")}${more}\n</workspaceSymbol>`;
	}

	/** Get-or-lazily-start the client for a server, deduping concurrent starts. */
	private async clientFor(cfg: LspServerConfig): Promise<LspClient | null> {
		const name = cfg.name as string;
		const existing = this.clients.get(name);
		if (existing) return existing;
		if (this.failed.has(name)) return null;
		const inflight = this.starting.get(name);
		if (inflight) return inflight;

		const startPromise = (async (): Promise<LspClient | null> => {
			const client = new LspClient({ ...cfg, rootUri: this.rootUri });
			try {
				await client.start();
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				// Uninstalled optional built-in default servers (e.g. gopls when Go
				// isn't installed) fail quietly unless debug logging is requested.
				const silentMissingDefault =
					code === "ENOENT" && this.defaultOnly.has(name) && process.env.SVELKA_DEBUG !== "1";
				if (!silentMissingDefault) {
					this.log(`[lsp] server '${name}' failed to start: ${why}`);
				}
				client.close();
				this.failed.add(name);
				return null;
			}
			this.clients.set(name, client);
			this.log(`[lsp] '${name}' started (${cfg.command})`);
			return client;
		})();
		this.starting.set(name, startPromise);
		try {
			return await startPromise;
		} finally {
			this.starting.delete(name);
		}
	}

	/** Render error/warning diagnostics into a compact block, or null if none. */
	private format(absPath: string, server: string, diags: Diagnostic[]): string | null {
		const relPath = relative(this.cwd, absPath) || absPath;
		const shown = diags
			.filter(
				(d) =>
					// A malformed server diagnostic can omit range even though the
					// type marks it required; drop those so the sort/format below
					// never dereferences undefined.range.start.
					d.range?.start != null &&
					(d.severity === undefined ||
						d.severity === DiagnosticSeverity.Error ||
						d.severity === DiagnosticSeverity.Warning),
			)
			// Most severe first (Error=1 < Warning=2), then by line.
			.sort(
				(a, b) =>
					(a.severity ?? 1) - (b.severity ?? 1) ||
					a.range.start.line - b.range.start.line,
			);
		if (shown.length === 0) return null;

		const lines = shown.slice(0, MAX_DIAGNOSTICS).map((d) => {
			const line = d.range.start.line + 1;
			const col = d.range.start.character + 1;
			const sev =
				d.severity === DiagnosticSeverity.Warning ? "warning" : "error";
			const code = d.code !== undefined ? ` [${d.code}]` : "";
			const msg = d.message.replace(/\s+/g, " ").trim();
			return `${relPath}:${line}:${col} ${sev}: ${msg}${code}`;
		});
		const more =
			shown.length > MAX_DIAGNOSTICS
				? `\n... and ${shown.length - MAX_DIAGNOSTICS} more`
				: "";
		return `<diagnostics server="${server}">\n${lines.join("\n")}${more}\n</diagnostics>`;
	}

	/** Kill every started server. Idempotent; safe in a process 'exit' handler. */
	shutdown(): void {
		for (const c of this.clients.values()) c.close();
		this.clients.clear();
	}
}
