// Shared MCP wiring for headless + TUI entrypoints: EnableMcp, deferred listing,
// resource accessors, deferred-server system-prompt section.

import type { CommandRegistry } from "../commands/registry.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { ToolContext, ToolResultData } from "../tools/types.ts";
import type { McpManager } from "./manager.ts";
import { MCP_CATALOG, authoritativeDomainFor } from "./catalog.ts";

/** Refresh ToolSearch catalog after mid-run tool registration. */
function refreshCatalog(registry: ToolRegistry, ctx: ToolContext): void {
	ctx.toolCatalog = registry
		.all()
		.map((t) => ({ name: t.name, description: t.description }));
}

/**
 * Wire lazy-MCP callbacks and resource tools onto ToolContext. Safe to call
 * even when no servers are configured (EnableMcp then reports empty deferred).
 */
export function wireMcpContext(
	mcp: McpManager,
	registry: ToolRegistry,
	ctx: ToolContext,
	commandRegistry?: CommandRegistry,
): void {
	ctx.deferredMcpServers = () => mcp.deferredServerNames();

	ctx.enableMcp = async (server: string): Promise<ToolResultData> => {
		const res = await mcp.enableServer(server);
		for (const t of res.tools) {
			if (!registry.get(t.name)) {
				try {
					registry.register(t);
				} catch {
					// Duplicate name: keep first definition (bridgedTools does the same).
				}
			}
		}
		// Tiered tool loading keeps a model-visible subset. Registering lazy MCP
		// tools in the full registry is not enough: expose the tools from the
		// server that was just enabled so the very next provider turn can call
		// them, matching EnableMcp's contract. No-op when tiering is disabled.
		if (res.ok && res.tools.length > 0) {
			ctx.attachVisibleTools?.(res.tools.map((tool) => tool.name));
		}
		if (commandRegistry) {
			for (const cmd of mcp.promptCommands()) {
				if (!commandRegistry.has(cmd.name)) {
					commandRegistry.register(cmd, "mcp");
				}
			}
		}
		refreshCatalog(registry, ctx);
		return { content: res.message, isError: !res.ok };
	};

	// Resource tools always delegate; empty connected set → clear message.
	ctx.listMcpResources = async (server) => {
		if (mcp.serverNames().length === 0) {
			const deferred = mcp.deferredServerNames();
			return {
				content:
					deferred.length > 0
						? `No MCP servers connected yet. Deferred (call EnableMcp): ${deferred.join(", ")}.`
						: "No MCP servers configured.",
				isError: true,
			};
		}
		const groups = await mcp.listResources(server);
		const lines: string[] = [];
		for (const g of groups) {
			if (g.resources.length === 0) continue;
			for (const r of g.resources) {
				const label = r.name ? `, ${r.name}` : "";
				const mime = r.mimeType ? ` (${r.mimeType})` : "";
				lines.push(`${g.server}: ${r.uri}${label}${mime}`);
			}
		}
		return { content: lines.length ? lines.join("\n") : "No MCP resources." };
	};

	ctx.readMcpResource = async (server, uri) => {
		if (mcp.serverNames().length === 0) {
			const deferred = mcp.deferredServerNames();
			return {
				content:
					deferred.length > 0
						? `No MCP servers connected. Deferred: ${deferred.join(", ")}. Call EnableMcp first.`
						: "No MCP servers configured.",
				isError: true,
			};
		}
		const res = await mcp.readResource(server, uri);
		return { content: res.content, isError: !res.ok };
	};
}

/** System-prompt block listing deferred MCP servers (empty → ""). */
export function deferredMcpPromptSection(mcp: McpManager): string {
	const names = mcp.deferredServerNames();
	if (names.length === 0) return "";
	return (
		`\n\n# Deferred MCP servers\n\n` +
		`These MCP servers are configured but NOT connected yet (saves tokens and ` +
		`startup time). When one matches the user's task, call EnableMcp yourself. ` +
		`Do not ask the user to enable it or type an MCP command. ` +
		`After a successful connect, that server's mcp__<server>__* tools appear on ` +
		`the NEXT model turn.\n\n` +
		// Recall is not a source. Observed live 2026-07-25: with the `mevzuat`
		// server connected and idle, the model answered a Turkish company-law
		// question from memory, labelled it common knowledge, and printed a
		// remembered decree number as if it were a citation. A wrong article
		// number that LOOKS sourced is worse than "I need to check", so the rule
		// below is stated as a prohibition, not a preference.
		`RECALL IS NOT A SOURCE. If a deferred server is authoritative for the ` +
		`question (legislation, case law, package documentation, live account or ` +
		`device state), you MUST enable it and read the real answer, even when you ` +
		`believe you already know. Do this WITHOUT being asked: the user saying ` +
		`"verify" is not a precondition. Never present a remembered statute, ` +
		`article, decree or version number as a citation.\n\n` +
		// Enabling the server is NOT the requirement; querying it is. Measured
		// 2026-07-25: asked in plain language ("patronum beni haber vermeden
		// kovdu"), the model called EnableMcp and then answered from memory
		// without running a single search. Phrasing decided whether it checked:
		// name the statute and it looked it up, describe the situation like a
		// normal person and it did not. Real users write the second way, so the
		// obligation is stated as a query count, which cannot be half-satisfied.
		`Enabling a server does not discharge this duty: you must actually CALL ` +
		`one of its tools and read the result. A turn that enables a server and ` +
		`then answers from memory is a violation.\n\n` +
		`This applies to everyday phrasing too. "I was fired without notice, what ` +
		`are my rights" is a legislation question exactly like "what does Labour ` +
		`Act article 17 say"; the absence of statute names in the question does ` +
		`not make recall acceptable. Translate the situation into the legal, ` +
		`technical or factual concept yourself, then search for THAT.\n\n` +
		`If a search genuinely returns nothing usable, say so and label the answer ` +
		`unverified. Never let silence pass as sourcing.\n\n` +
		`Deferred: ${names.join(", ")}.` +
		authoritativeSourceLines(names) +
		installableSourceLines(names)
	);
}

/**
 * Capabilities the user has NOT installed, so the model can offer them at the
 * moment they would help.
 *
 * Discovery is otherwise impossible: nobody types "/mcp search" for a tool they
 * do not know exists ("if I do not learn about it, it will not occur to me",
 * 2026-07-25). A catalog only pays off if the offer arrives with the
 * question, not before it. Hence: mention it when the topic matches, once, and
 * never nag.
 */
function installableSourceLines(installed: string[]): string {
	const have = new Set(installed.map((n) => n.toLowerCase()));
	const missing = MCP_CATALOG.filter((e) => !have.has(e.name));
	if (missing.length === 0) return "";
	return (
		`\n\nNOT installed, available via \`/mcp add <name>\`:\n` +
		missing.map((e) => `- ${e.name}: ${e.authoritativeFor}`).join("\n") +
		`\nIf the user asks something one of these is authoritative for, say in one ` +
		`line that it exists and what it would give them, then answer as best you ` +
		`can with what you have. Offer once per topic; never repeat it or block on it.`
	);
}

/**
 * For each deferred server we curate, spell out WHAT IT IS AUTHORITATIVE FOR.
 *
 * A bare name list makes the model infer the trigger, and inference fails
 * exactly where it matters: measured 2026-07-25, with `mevzuat` available the
 * model checked the source for two Turkish company-law questions but answered a
 * labour-law one from memory, because those figures felt settled. Naming the
 * domain turns "guess whether this server is relevant" into a lookup.
 */
function authoritativeSourceLines(names: string[]): string {
	const known = names
		.map((n) => ({ name: n, domain: authoritativeDomainFor(n) }))
		.filter((e): e is { name: string; domain: string } => e.domain !== undefined);
	if (known.length === 0) return "";
	return (
		`\n\nAuthoritative sources among them (use these instead of recall):\n` +
		known.map((e) => `- ${e.name}: ${e.domain}`).join("\n")
	);
}
