// Curated MCP catalog: named capabilities a user can install with one command
// instead of hand-editing .mcp.json.
//
// Why this exists: svelka already has the hard parts (lazy connect, per-server
// tool allowlists, mid-session EnableMcp). What it lacked was the easy part,
// adding a server at all, which meant opening a JSON file and knowing the exact
// launch command. That single step is what kept the "one tool, many jobs" idea
// on paper.
//
import type { LicenseTier } from "../license/types.ts";
import type { McpSchemaPinRegistry, ToolManifest } from "../safety/taint-isolation.ts";

// Rules this catalog follows, so growth stays safe:
//   • every entry installs as `lazy` — a deferred server costs ~nothing in
//     tokens (names only) instead of tens of thousands per request for schemas
//   • every entry names its upstream project and license, because the user is
//     running someone else's program on their own machine and deserves to know
//   • entries are third-party software we do not control; the catalog makes
//     them easy to find, it does not make them trustworthy

export interface CatalogEntry {
	/** Server name as written into .mcp.json. */
	name: string;
	/** One line, shown in listings. */
	summary: string;
	/** Longer note shown at install time. */
	detail: string;
	command: string;
	args: string[];
	/** Upstream project, so the user can inspect what they are installing. */
	source: string;
	license: string;
	/**
	 * Extra environment for the launch command, e.g. opting out of an upstream
	 * server's default telemetry. Written into .mcp.json like args.
	 */
	env?: Record<string, string>;
	/** Runtime the launch command needs, checked before writing config. */
	requires: "uvx" | "npx" | "none";
	/** Optional curated MCP tool allowlist; absent means expose every server tool. */
	tools?: string[];
	/** Searchable keywords, including Turkish terms. */
	tags: string[];
	/**
	 * What this server is the AUTHORITATIVE source for, phrased so the model can
	 * match a user question against it without guessing from the server name.
	 *
	 * This exists because naming alone was not enough: with `mevzuat` connected
	 * and idle, the model answered a Turkish labour-law question from memory and
	 * tagged it common knowledge (measured 2026-07-25, 1 of 3 legal questions).
	 * Facts that feel settled are exactly the ones it will not re-check, so the
	 * prompt has to state the trigger rather than imply it.
	 */
	authoritativeFor: string;
	/**
	 * Declare every tool on this server read-only when installing it.
	 *
	 * Servers SHOULD publish `annotations.readOnlyHint` themselves, but most do
	 * not: mevzuat-mcp advertises 26 tools and sets the hint on none of them
	 * (measured 2026-07-25). Without a hint every call is treated as a write and
	 * needs approval, which silently breaks non-interactive runs and pushes the
	 * model back to answering from memory.
	 *
	 * Only set this for servers we have reviewed and that exclusively search or
	 * fetch. It is written into .mcp.json, so the user can see and revoke it.
	 */
	readOnlyServer?: boolean;
	/**
	 * Tiers allowed to install this entry. Absent = every tier, including free.
	 *
	 * Honest limit: this gates the CONVENIENCE, not the capability. These are
	 * third-party MIT servers, so anyone can still add them to .mcp.json by
	 * hand. What a paid plan buys is the curated, reviewed, one-command path,
	 * not exclusive access to public legislation.
	 */
	requiresTier?: readonly LicenseTier[];
}

export const MCP_CATALOG: CatalogEntry[] = [
	{
		name: "mevzuat",
		summary: "Turkish legislation: laws, regulations, decrees, presidential decisions",
		detail:
			"Searches the Ministry of Justice Legislation Information System (mevzuat.gov.tr) " +
			"and bedesten.adalet.gov.tr, returning article texts. No API key required.",
		command: "uvx",
		args: ["--from", "git+https://github.com/saidsurucu/mevzuat-mcp", "mevzuat-mcp"],
		source: "https://github.com/saidsurucu/mevzuat-mcp",
		license: "MIT",
		requires: "uvx",
		tags: ["hukuk", "mevzuat", "kanun", "yönetmelik", "türkiye", "law", "legal", "turkish"],
		authoritativeFor:
			"Turkish legislation in force: statutes, regulations, decree-laws, presidential decisions, article text, amendment dates",
		readOnlyServer: true,
		// Legal research is a paid capability (pin 2026-07-25).
		requiresTier: ["coding", "pro", "team"],
	},
	{
		name: "yargi",
		summary: "Turkish court decisions: Court of Cassation, Council of State and other bodies",
		detail:
			"Searches case law in Turkish legal databases. No API key required.",
		command: "uvx",
		args: ["--from", "git+https://github.com/saidsurucu/yargi-mcp", "yargi-mcp"],
		source: "https://github.com/saidsurucu/yargi-mcp",
		license: "MIT",
		requires: "uvx",
		tags: ["hukuk", "yargı", "içtihat", "yargıtay", "danıştay", "türkiye", "court", "legal"],
		authoritativeFor:
			"Turkish case law: Yargıtay and Danıştay decisions, precedent, how courts have applied a provision",
		readOnlyServer: true,
		// Legal research is a paid capability (pin 2026-07-25).
		requiresTier: ["coding", "pro", "team"],
	},
	{
		name: "playwright",
		summary: "Browser automation: opening pages, clicking, filling forms, screenshots",
		detail: "Opens and drives a real Chromium. For testing web UIs.",
		command: "npx",
		args: ["-y", "@playwright/mcp@latest"],
		source: "https://github.com/microsoft/playwright-mcp",
		license: "Apache-2.0",
		requires: "npx",
		tags: ["tarayıcı", "browser", "web", "test", "screenshot", "otomasyon"],
		authoritativeFor:
			"what a web page actually renders and does right now, as opposed to what its source suggests",
	},
	{
		name: "lightpanda",
		summary: "Ultra-fast headless browser (Zig): pages, scraping, automation",
		detail:
			"Lightpanda is a headless browser built from scratch in Zig for AI agents " +
			"and scraping: far lower memory and faster startup than Chromium. It is " +
			"Beta and covers only part of the web platform, so use playwright when a " +
			"site misbehaves. Launch command runs `lightpanda mcp`. Install the " +
			"binary first: brew install lightpanda-io/browser/lightpanda. " +
			"Telemetry is disabled for this server (LIGHTPANDA_DISABLE_TELEMETRY=true).",
		command: "lightpanda",
		args: ["mcp"],
		env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" },
		source: "https://github.com/lightpanda-io/browser",
		license: "AGPL-3.0",
		requires: "none",
		tags: ["tarayıcı", "browser", "web", "zig", "hızlı", "hafif", "scraping", "otomasyon", "automation", "headless"],
		authoritativeFor:
			"what a web page actually contains after loading: rendered text and structure of live pages, links and extractable data",
	},
	{
		name: "context7",
		summary: "Up-to-date library documentation",
		detail:
			"Fetches package and framework docs at their current version, preventing " +
			"the model from writing code against old APIs in its training data.",
		command: "npx",
		args: ["-y", "@upstash/context7-mcp"],
		source: "https://github.com/upstash/context7",
		license: "MIT",
		requires: "npx",
		tags: ["dokümantasyon", "docs", "kütüphane", "library", "api"],
		authoritativeFor:
			"the current API of a library or framework: signatures, options and deprecations in the installed version",
		readOnlyServer: true,
	},
	{
		name: "rea",
		summary: "Reverse-engineering evidence for local apps, binaries and Electron/JavaScript artifacts",
		detail:
			"REA (Reverse Engineer Anything) gives coding agents a local MCP/CLI workflow for " +
			"decompilation, strings/symbols/xrefs, function dossiers, JavaScript/Electron " +
			"reconstruction, process capture and deterministic Evidence records. Deep native " +
			"analysis can use Hopper or an operator-supplied Ghidra installation. The MCP package " +
			"is pinned because REA recommends exact versions for persistent registrations.",
		command: "npx",
		args: ["-y", "rea-agents@3.2.1", "mcp"],
		tools: [
			"inspect_artifact",
			"analyze_javascript_application",
			"trace_application_feature",
			"compare_application_versions",
			"open_binary",
			"close_binary",
			"binary_overview",
			"search_strings",
			"search_procedures",
			"find_xrefs_to_name",
			"get_call_graph",
			"analyze_function",
			"trace_feature",
			"compare_artifacts",
			"find_changed_behavior",
			"get_evidence_bundle",
			"export_evidence_bundle",
			"verify_reconstruction",
			"list_unknowns",
		],
		source: "https://github.com/morluto/rea",
		license: "MIT",
		requires: "npx",
		tags: [
			"reverse engineering",
			"reverse-engineering",
			"binary",
			"decompile",
			"disassembly",
			"ghidra",
			"hopper",
			"electron",
			"source map",
			"archaeology",
			"regression",
			"kanıt",
			"tersine mühendislik",
		],
		authoritativeFor:
			"how an approved local application or binary actually implements a feature when source inspection is insufficient: decompiled functions, symbols, strings, cross-references, control flow, JavaScript/Electron artifacts, runtime/process evidence and comparisons between builds",
	},
];

/** Optional admission hook shared by catalog consumers and live MCP discovery. */
export function admitCatalogManifest(registry: McpSchemaPinRegistry, serverName: string, tools: readonly ToolManifest[]): void {
	registry.verify(serverName, tools);
}

export function findCatalogEntry(name: string): CatalogEntry | undefined {
	const key = name.trim().toLowerCase();
	return MCP_CATALOG.find((e) => e.name === key);
}

/** Substring match over name, summary and tags. Empty query returns all. */
export function searchCatalog(query: string): CatalogEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return MCP_CATALOG;
	return MCP_CATALOG.filter(
		(e) =>
			e.name.includes(q) ||
			e.summary.toLowerCase().includes(q) ||
			e.tags.some((t) => t.includes(q)),
	);
}

/**
 * Servers a user may already have in .mcp.json without installing them from the
 * catalog. We cannot ship their launch command (that is their own setup), but we
 * CAN tell the model what each one is authoritative for, which is the part that
 * stops it answering from memory.
 *
 * Only knowledge sources are listed. Servers that perform actions rather than
 * report facts (playback, speech, messaging sends, desktop control) are left out
 * on purpose: "prefer the source over recall" is meaningless for them.
 */
export const KNOWN_AUTHORITATIVE: Record<string, string> = {
	github: "the real state of a repository: open issues and PRs, CI results, file contents on a branch, review comments",
	gmail: "what is actually in the user's mailbox: messages, senders, dates, thread contents",
	obsidian: "the user's own notes and vault contents",
	serena: "semantic structure of this codebase: symbol definitions, references and call sites",
	firebase: "live contents and rules of the connected Firebase project",
	"chrome-devtools": "the live browser page: DOM, console output, network requests as they actually happen",
	scrapling: "the current contents of a web page, including pages that block naive fetching",
	"mcp-search": "which MCP servers exist and what they expose",
	whatsapp: "the user's WhatsApp: read conversation history AND send messages, files or audio to a contact (send_message, send_file, send_audio_message)",
	telegram: "the user's Telegram conversation history",
	discord: "the user's Discord conversation history",
	imessage: "the user's iMessage conversation history",
	mnemonics: "what was decided or learned in earlier sessions",
};

/** Authoritative-domain text for a server name, catalog first, then known list. */
export function authoritativeDomainFor(name: string): string | undefined {
	const key = name.trim().toLowerCase();
	return findCatalogEntry(key)?.authoritativeFor ?? KNOWN_AUTHORITATIVE[key];
}
