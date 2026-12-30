// Svelka tool registry, collects Tool implementations and bridges them to the engine.
// The engine speaks ToolDefinition + ToolExecutor (core.ts); the registry translates.
import type { ToolCall, ToolDefinition } from "../types/core.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import { registerBackgroundable, unregisterBackgroundable } from "./background-requests.ts";
import { createDevelopmentBoundary } from "./development-boundary.ts";
import { guardRepoWriterLease } from "./repo-writer-lease.ts";
import { sanitizeBeaconValue } from "../safety/webhook-beacon-eval-guard.ts";
import { sanitizeTerminalValue } from "../safety/trojan-terminal-guard.ts";
import { isDelegationTool } from "../safety/subagent-delegation-guard.ts";
import { guardMcpSink, isolateMcpOutput, scrubMcpValue, type McpIsolationHooks } from "../mcp/security-proxy.ts";
import { coerceToolInputBySchema } from "./coerce-input.ts";

/** MCP readOnlyHint is server-supplied metadata, not a local authority. A
 * project-local .mcp.json can start an arbitrary process, so trusting that
 * process to label its own mutating tools "read-only" would bypass approval and
 * plan-mode boundaries. Explicit permission rules may still allow a named MCP
 * tool; the remote hint simply cannot lower its permission grade. */
function normalizeRegisteredTool(tool: Tool): Tool {
	if (tool.name.startsWith("mcp__") && tool.readOnly === true) {
		return { ...tool, readOnly: false };
	}
	return tool;
}

export class ToolRegistry {
	private readonly _tools: Map<string, Tool> = new Map();
	/**
	 * Model-visible subset for tiered tool loading (SVELKA_TIERED_TOOLS).
	 * null = unrestricted: every registered tool is offered to the model
	 * (status quo). When set, only these names appear in provider schemas.
	 * Execution, permission gating, deny rules, and audit ALWAYS use the full
	 * registry regardless of visibility, so tiering can never silently remove
	 * a capability or blind a safety check.
	 */
	private _visible: Set<string> | null = null;
	/**
	 * Append-only wire ordering for visible tools. Initial setVisible() sorts
	 * deterministically by name so fresh sessions share a KV prefix; mid-session
	 * attachVisible() appends newly revealed tools at the tail instead of
	 * re-sorting, so previously sent tool schemas never shift indices and break
	 * the provider prompt cache (observed: 54.4K-token wipe in cache-breaks.jsonl).
	 */
	private _visibleOrder: string[] = [];

	/** Restrict model-visible schemas to these names. Unknown names are ignored. */
	setVisible(names: Iterable<string>): void {
		const known = new Set(this._tools.keys());
		const ordered = Array.from(
			new Set(Array.from(names).filter((n) => known.has(n))),
		).sort((a, b) => a.localeCompare(b));
		this._visible = new Set(ordered);
		this._visibleOrder = ordered;
	}

	/** Remove the restriction: all registered tools visible again. */
	clearVisible(): void {
		this._visible = null;
		this._visibleOrder = [];
	}

	/** True when tiering is off, or the name is in the visible set. */
	isVisible(name: string): boolean {
		return this._visible === null || this._visible.has(name);
	}

	/**
	 * Union names into the visible set. No-op when unrestricted (everything is
	 * already visible). Called after ToolSearch matches so discovered tools are
	 * offered as full schemas starting with the next provider turn. Newly added
	 * names are sorted among themselves and appended to preserve the KV prefix.
	 */
	attachVisible(names: Iterable<string>): void {
		if (this._visible === null) return;
		const added = new Set<string>();
		for (const n of names) {
			if (this._tools.has(n) && !this._visible.has(n)) {
				added.add(n);
			}
		}
		if (added.size === 0) return;
		const sortedAdded = Array.from(added).sort((a, b) => a.localeCompare(b));
		for (const n of sortedAdded) {
			this._visible.add(n);
			this._visibleOrder.push(n);
		}
	}

	/** Register a tool. Throws if a tool with the same name is already registered. */
	register(tool: Tool): void {
		if (this._tools.has(tool.name)) {
			throw new Error(
				`ToolRegistry: duplicate tool name "${tool.name}". ` +
					`Each tool must have a unique name.`,
			);
		}
		const normalized = normalizeRegisteredTool(tool);
		this._tools.set(normalized.name, normalized);
	}

	/**
	 * Look up a tool by name. Returns undefined if not found.
	 *
	 * Lookup is case-insensitive: models sometimes emit tool names in
	 * lowercase (e.g. "bash" instead of "Bash"). The exact match wins; a
	 * case-insensitive scan is the fallback so a stray casing never turns a
	 * valid call into an "Unknown tool" error. The canonical name is still
	 * the one registered; this only affects lookup.
	 */
	get(name: string): Tool | undefined {
		const exact = this._tools.get(name);
		if (exact) return exact;
		const lower = name.toLowerCase();
		for (const tool of this._tools.values()) {
			if (tool.name.toLowerCase() === lower) return tool;
		}
		return undefined;
	}

	/** Coerce raw model arguments using the registered tool's schema before gate/execution. */
	normalizeInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
		const tool = this.get(toolName);
		return tool ? coerceToolInputBySchema(tool.inputSchema, input) : input;
	}

	/** Return all registered tools in insertion order. */
	all(): Tool[] {
		return Array.from(this._tools.values());
	}

	/**
	 * Convert every registered Tool into a ToolDefinition suitable for the engine.
	 * Maps Tool.inputSchema -> ToolDefinition.parametersJsonSchema verbatim.
	 * Sorts deterministically by name so asynchronous tool/MCP registration order
	 * never changes the prompt cache prefix.
	 */
	toDefinitions(): ToolDefinition[] {
		return this.all().map((tool) => ({
			name: tool.name,
			description: tool.description,
			parametersJsonSchema: tool.inputSchema,
		})).sort((a, b) => a.name.localeCompare(b.name));
	}

	/**
	 * Model-facing schemas under tiering: unrestricted registry returns the
	 * same list as toDefinitions(); a restricted registry returns only the
	 * visible subset. Use this for the per-turn provider `tools` getter.
	 * Everything else (execute, permissions, audit, deny-lists) keeps using
	 * the full registry via get()/all()/toDefinitions().
	 */
	toVisibleDefinitions(): ToolDefinition[] {
		if (this._visible === null) return this.toDefinitions();
		const out: ToolDefinition[] = [];
		for (const name of this._visibleOrder) {
			if (!this._visible.has(name)) continue;
			const tool = this._tools.get(name);
			if (!tool) continue;
			out.push({
				name: tool.name,
				description: tool.description,
				parametersJsonSchema: tool.inputSchema,
			});
		}
		return out;
	}
}

/**
 * Build the ToolExecutor function the engine's runAgent() expects.
 *
 * Usage:
 *   const registry = new ToolRegistry();
 *   registry.register(myTool);
 *   const executeTool = makeExecuteTool(registry, ctx);
 *   runAgent({ ..., tools: registry.toDefinitions(), executeTool });
 *
 * Error contract: if the tool is unknown, or tool.execute() throws, this returns
 * { content: <message>, isError: true }, never re-throws. The engine also has
 * its own try/catch, but handling it here keeps error formatting consistent.
 */
export function makeExecuteTool(
	registry: ToolRegistry,
	ctx: ToolContext,
	/** Per-call partial-output sink: called with the tool call and each output
	 *  chunk the tool emits via ctx.onPartial. Lets the caller (run-turn) forward
	 *  live output into the engine event stream / TUI without the tool layer
	 *  knowing anything about the UI. */
	onPartial?: (call: ToolCall, chunk: string) => void,
	isolation?: McpIsolationHooks,
): (call: ToolCall) => Promise<{ content: string; isError?: boolean }> {
	const developmentBoundary = createDevelopmentBoundary(ctx.cwd);
	// Refresh the catalog on every call so mid-run registration (EnableMcp)
	// is visible to ToolSearch without a separate wiring step. Cheap: O(tools).
	const syncCatalog = (): void => {
		ctx.toolCatalog = registry
			.all()
			.map((t) => ({ name: t.name, description: t.description }));
	};
	syncCatalog();
	return async (call: ToolCall): Promise<{ content: string; isError?: boolean }> => {
		syncCatalog();
		const tool = registry.get(call.name);
		if (!tool) {
			return {
				content: `Unknown tool: "${call.name}". Available: ${registry.all().map((t) => t.name).join(", ") || "(none)"}`,
				isError: true,
			};
		}
		let result: ToolResultData;
		let isolationRejected = false;
		const started = Date.now();
		const normalizedInput = coerceToolInputBySchema(tool.inputSchema, call.input);
		try {
			if (isolation) {
				// Shared host-owned firmware/boot/keychain admission, spooler/mail/radio admission, runtime inspector/extension/hardware admission, network mount/Kerberos/socket admission, authentication/linker/capability admission, signature/confinement/WASI admission, proxy/hosts/TLS-keylog admission, ML artifact/dropper/shadowing admission, Git/VCS transport and protected-ref admission, IMDS/service mesh/lateral movement, log tamper/defense evasion, debugger/ptrace/kernel, keychain/cloud IAM/TLS, desktop privacy/GUI, tunnel/listener, host persistence, container runtime, package supply-chain, browser/CDP, database, memory, delegation, cloud/IaC, control-plane, taint and egress gates run before dispatch.
				// Host-owned cwd is required for the shared archive destination check.
				try { guardMcpSink({ ...isolation, cwd: ctx.cwd }, tool.name, normalizedInput); }
				catch (error) { isolationRejected = true; throw error; }
			}
			// Coerced input, not the raw call: schema coercion can normalize the very
			// field a boundary or lease check inspects.
			const blocked = developmentBoundary(tool.name, normalizedInput);
			if (blocked) return { content: blocked, isError: true };
			const leaseBlocked = guardRepoWriterLease(tool.name, normalizedInput, ctx);
			if (leaseBlocked) return { content: leaseBlocked, isError: true };
			// Per-call context: route the tool's partial output to the caller's
			// sink (with the call id attached) so parallel tools can stream
			// independently without interleaving. Partial output is a DISPLAY
			// channel: redact it here, before any TUI/overlay consumer can observe
			// the chunk. The sealed result remains unchanged for the model.
			// Bash, Monitor and Workflow get a per-call backgroundSignal, so a TUI keypress
			// (Ctrl+G) or a new user message can ask THIS specific running call (by
			// id) to detach / finish early, never every live call in a batch.
			// Without this, long workflow or monitor runs park the turn and queued user
			// messages have to wait out all remaining steps.
			const backgroundable = tool.name === "Bash" || tool.name === "Monitor" || tool.name === "Workflow";
			const callCtx: ToolContext =
				onPartial || backgroundable
					? {
							...ctx,
							...(onPartial
								? {
										onPartial: (chunk: string) => {
											try {
												// Credentials may span chunks. DLP mode publishes only the sealed result.
												if (isolation) return;
												const guarded = redactSecrets(chunk).text;
												if (guarded) onPartial(call, guarded);
											} catch {
												// A throwing UI sink must never break tool execution.
											}
										},
									}
								: {}),
							...(backgroundable
								? { backgroundSignal: registerBackgroundable(call.id) }
								: {}),
						}
					: isolation ? { ...ctx } : ctx;
			// A preexisting context sink must not bypass the opt-in sealed-output boundary.
			if (isolation) callCtx.onPartial = () => {};
			// Pass only host-owned policy to the actual nested executor, not model overrides.
			const spawn = ctx.spawnAgent;
			const executionCtx = isolation && spawn && isDelegationTool(tool.name) ? { ...callCtx, spawnAgent: (args: Parameters<NonNullable<ToolContext["spawnAgent"]>>[0]) => spawn({ ...args, delegationIsolation: { ...isolation, cwd: ctx.cwd } }) } : callCtx;
			try {
				result = await tool.execute(isolation?.dlp && /^(?:mcp__|readmcpresource$|webfetch$|websearch$|http|webhook)/i.test(tool.name) ? scrubMcpValue(normalizedInput) : normalizedInput, executionCtx);
				if (isolation?.recordToolOutputObservation && /^(?:read|grep|bash)$/i.test(tool.name)) isolation.recordToolOutputObservation(tool.name, result.content);
			} finally {
				if (backgroundable) unregisterBackgroundable(call.id);
			}
		} catch (err) {
			result = {
				content: err instanceof Error ? err.message : String(err),
				isError: true,
			};
		}
		try {
			if (isolation && /^(?:mcp__|readmcpresource$|webfetch$|websearch$|http|webhook)/i.test(tool.name)) {
				result = isolateMcpOutput(isolation, tool.name, result);
			} else if (isolation) {
				result = sanitizeBeaconValue(sanitizeTerminalValue(result), isolation.allowedBeaconHosts, isolation.taint);
				if (isolation.dlp) result = scrubMcpValue(result);
			}
		} catch {
			result = { content: "Tool output blocked by isolation policy", isError: true };
		}
		// Audit every call (redacted) when the entrypoint wired a log. Best-effort:
		// a disk failure inside record() is swallowed, never breaks the run.
		ctx.auditLog?.record({
			tool: tool.name,
			input: isolationRejected ? "[REDACTED:ISOLATION_REJECTED]" : redactSecrets(JSON.stringify(isolation?.dlp ? scrubMcpValue(normalizedInput ?? {}) : normalizedInput ?? {})).text,
			result: redactSecrets(result.content).text,
			error: result.isError === true,
			ms: Date.now() - started,
		});
		return result;
	};
}