import type { LocalCommand } from "../types.ts";
import { addMcpServer, hasRuntime, loadMcpServers } from "../../mcp/config.ts";
import { findCatalogEntry, searchCatalog } from "../../mcp/catalog.ts";
import { resolveEntitlement } from "../../license/store.ts";
import { PRICING_URL } from "../../license/entitlements.ts";
import { McpManager } from "../../mcp/manager.ts";

export const mcpCommand: LocalCommand = {
	type: "local",
	name: "mcp",
	description:
		"MCP servers: /mcp [list [--json]|add <name>|search <query>|status|test]. " +
		"Adding installs from a curated catalog, no JSON editing.",
	async execute(input, ctx) {
		const jsonMode = input.args.includes("--json");
		const args = input.args.filter((arg) => arg !== "--json");
		const sub = args[0]?.toLowerCase();

		// The desktop needs configuration, not a live diagnostic. In particular,
		// never let a Settings refresh turn into /mcp test and start every lazy
		// third-party process.
		if (jsonMode && args.length > 0 && sub !== "list") {
			return { content: "Usage: /mcp [list] --json", isError: true };
		}

		// ── search: discover what can be installed ──────────────────────────
		if (sub === "search" || sub === "ara") {
			const hits = searchCatalog(args.slice(1).join(" "));
			if (hits.length === 0) {
				return { content: "No catalog entry matched. /mcp search (no query) lists all." };
			}
			const lines = ["Catalog:"];
			for (const e of hits) {
				const planTag = e.requiresTier ? `  [${e.requiresTier.join("/")}]` : "";
				lines.push(`  ${e.name}${planTag}  ${e.summary}`);
				lines.push(`    ${e.detail}`);
				lines.push(`    source: ${e.source}  ·  license: ${e.license}`);
			}
			lines.push("", "Install with: /mcp add <name>");
			return { content: lines.join("\n") };
		}

		// ── add: write the server into .mcp.json ────────────────────────────
		if (sub === "add" || sub === "ekle") {
			const name = args[1];
			if (!name) {
				return {
					content:
						"Usage: /mcp add <name>\nSee what is available: /mcp search",
					isError: true,
				};
			}
			const entry = findCatalogEntry(name);
			if (!entry) {
				const near = searchCatalog(name)
					.map((e) => e.name)
					.slice(0, 4);
				return {
					content:
						`Not in the catalog: ${name}` +
						(near.length ? `\nDid you mean: ${near.join(", ")}` : "") +
						"\nList everything: /mcp search",
					isError: true,
				};
			}
			// Paid-tier entries: check the plan before touching anything. The user
			// can still add the server by hand (it is third-party MIT software),
			// so this gates the one-command path, not the underlying capability.
			if (entry.requiresTier) {
				const ent = resolveEntitlement(Math.floor(Date.now() / 1000));
				const allowed = entry.requiresTier.includes(ent.tier) && !ent.expired;
				if (!allowed) {
					return {
						content: [
							`'${entry.name}' is part of ${entry.requiresTier.join("/")} (current plan: ${ent.tier}).`,
							`  ${entry.summary}`,
							`  Upgrade: ${PRICING_URL}`,
						].join("\n"),
						isError: true,
					};
				}
			}
			// Fail before writing config that could never launch.
			if (entry.requires !== "none" && !hasRuntime(entry.requires)) {
				return {
					content:
						`'${entry.name}' needs ${entry.requires} on your PATH, which was not found.\n` +
						(entry.requires === "uvx"
							? "  Install uv:  curl -LsSf https://astral.sh/uv/install.sh | sh"
							: "  Install Node.js, which provides npx."),
					isError: true,
				};
			}
			// A direct-binary server (requires: "none") still needs its executable
			// on PATH, so check the launch command itself before writing config.
			if (entry.requires === "none" && !hasRuntime(entry.command)) {
				return {
					content:
						`'${entry.name}' needs '${entry.command}' on your PATH, which was not found.\n` +
						"  Install it with:  brew install " +
						(entry.command === "lightpanda"
							? "lightpanda-io/browser/lightpanda"
							: entry.command),
					isError: true,
				};
			}
			const res = addMcpServer(ctx.cwd, {
				name: entry.name,
				command: entry.command,
				args: entry.args,
				env: entry.env,
				tools: entry.tools,
				readOnly: entry.readOnlyServer === true,
			});
			if (!res.ok) return { content: `Could not add: ${res.error}`, isError: true };
			return {
				content: [
					`${res.replaced ? "Updated" : "Added"} '${entry.name}' in ${res.path}`,
					`  ${entry.summary}`,
					`  source: ${entry.source}  ·  license: ${entry.license}`,
					"",
					"Installed as lazy: it stays disconnected until the model needs it,",
					"so it costs nothing on turns that do not use it.",
					"Restart nakata to pick it up.",
				].join("\n"),
			};
		}

		const servers = loadMcpServers(ctx.cwd);
		if (jsonMode) {
			// Do not return command/args/env. Arguments and environment values can
			// contain credentials; the UI only needs safe capability metadata.
			return {
				content: JSON.stringify(
					servers.map((server) => ({
						name: server.name,
						lazy: server.lazy === true,
						readOnly: server.readOnly === true,
						toolAllowlistCount: server.tools?.length ?? null,
					})),
				),
			};
		}
		if (servers.length === 0) {
			return {
				content:
					"No MCP servers configured.\n" +
					"  See what is available: /mcp search\n" +
					"  Install one:           /mcp add <name>",
			};
		}
		if (args[0] === "test" || args[0] === "status") {
			const logs: string[] = [];
			const manager = new McpManager(ctx.cwd);
			try {
				await manager.start((line) => logs.push(line));
				// Diagnostics must exercise lazy servers too, not only eager ones.
				await manager.enableAllDeferred();
				const connected = new Set(manager.serverNames());
				const lines = [
					`MCP diagnostic: ${connected.size}/${servers.length} connected`,
					...servers.map((server) => {
						const tag = server.lazy ? "lazy" : "eager";
						return `  ${connected.has(server.name) ? "ok" : "FAIL"}  ${server.name} (${tag})`;
					}),
				];
				if (logs.length > 0) lines.push("", "Details", ...logs.map((line) => `  ${line}`));
				return {
					content: lines.join("\n"),
					isError: connected.size !== servers.length,
				};
			} finally {
				manager.shutdown();
			}
		}
		if (args.length > 0 && sub !== "list") {
			return {
				content: "Usage: /mcp [list|add <name>|search <query>|status|test]",
				isError: true,
			};
		}

		const lines = ["Configured MCP servers:"];
		for (const s of servers) {
			const lazyTag = s.lazy ? " [lazy]" : " [eager]";
			lines.push(`  ${s.name}${lazyTag}: ${[s.command, ...s.args].join(" ")}`);
			// Surface the tool allowlist so the token-saving lever is discoverable: a
			// server with no allowlist hands the model ALL its tools every turn.
			if (s.tools !== undefined) {
				lines.push(
					`    tool allowlist (${s.tools.length}): ${s.tools.length ? s.tools.join(", ") : "(none, this server exposes no tools)"}`,
				);
			} else {
				lines.push("    tool allowlist: none, exposes ALL of this server's tools");
			}
		}
		lines.push(
			"",
			'Lazy servers start deferred: the model calls EnableMcp when needed.',
			'Set "lazy": true on a server (or SVELKA_MCP_LAZY=1 for all).',
			'Trim a heavy server with a "tools" allowlist so only those tools are bridged',
			'after connect:  "tools": ["tool_a", "tool_b"].',
			"Live connection status + tool counts are in the startup log when Nakata launches.",
			"Run /mcp test for an active connection check (connects ALL servers, including lazy).",
			"Add more capabilities: /mcp search  ·  /mcp add <name>",
		);
		return { content: lines.join("\n") };
	},
};
