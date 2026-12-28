// Prompt-cache keepalive controller.
//
// LLM prompt caching (Anthropic, DeepSeek, Google Gemini, OpenAI) operates with
// a strict server-side TTL (typically 5 minutes / 300 seconds). When an operator
// spends >5 minutes reading output, drafting a prompt, or stepping away, the
// cached prefix drops out of GPU memory and subsequent turns pay full cache-write
// price and high TTFT latency.
//
// This controller keeps the cached prefix warm during idle periods:
//   1. Armed when a turn finishes (operator is idle).
//   2. At the 4-minute mark (240s), dispatches a minimal ephemeral ping:
//      - Same model, same system prompt, same tools, same conversation messages
//      - Ephemeral dummy user message (" ") if the last message is assistant
//      - maxTokens: 1, toolChoice: "none", isKeepalive: true
//   3. Refreshes the server-side TTL without advancing conversation state or
//      polluting session files.
//   4. Capped at MAX_CONSECUTIVE_PINGS (default 3 = 12-15 min protection) so an
//      abandoned terminal never burns unbounded background quota.
//   5. Disarmed on idle user activity (drafting the next prompt).
//   6. Mid-turn: while a long tool executes (build/test/fetch > TTL) the caller
//      re-arms on tool_start and pings through it — a skipped tick never kills
//      the chain (it reschedules while a provider response is streaming).

import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionRequest, ConversationMessage, ToolDefinition } from "../types/core.ts";

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 240_000; // 4 minutes
export const DEFAULT_MAX_CONSECUTIVE_PINGS = 3;
export const DEFAULT_MIN_PROMPT_CHARS = 8_000; // ~2,000 tokens
export const KEEPALIVE_TIMEOUT_MS = 10_000;

export interface KeepaliveDeps {
	getProvider: () => LLMProvider | undefined;
	getModel: () => string;
	getSystemPrompt: () => string;
	getTools: () => ToolDefinition[];
	getMessages: () => ConversationMessage[];
	getCacheSessionId?: () => string | undefined;
	getTemperature?: () => number | undefined;
	getReasoningEffort?: () => CompletionRequest["reasoningEffort"];
	getSnapshot?: () =>
		| {
				model: string;
				systemPrompt: string;
				messages: ConversationMessage[];
				tools: ToolDefinition[];
				reasoningEffort?: CompletionRequest["reasoningEffort"];
		  }
		| undefined;
	isBusy: () => boolean;
	/**
	 * True while a tool is executing inside a busy turn (build, test, fetch).
	 * When a tool runs, the prompt-cache TTL is exactly what is at risk, so the
	 * ping is allowed through. While a provider response streams (busy, no tool
	 * running) the ping is skipped but rescheduled. Optional: omit to keep the
	 * legacy behavior of skipping the entire busy period.
	 */
	isToolRunning?: () => boolean;
	intervalMs?: number;
	maxPings?: number;
	minPromptChars?: number;
	onPing?: (status: "sent" | "skipped" | "aborted" | "error", details?: string) => void;
}

export class PromptCacheKeepalive {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private activeAbort: AbortController | null = null;
	private consecutivePings = 0;
	private readonly intervalMs: number;
	private readonly maxPings: number;
	private readonly minPromptChars: number;

	constructor(private readonly deps: KeepaliveDeps) {
		const envInterval = Number(process.env.NAKATA_KEEPALIVE_INTERVAL_MS);
		this.intervalMs = !Number.isNaN(envInterval) && envInterval > 0
			? envInterval
			: deps.intervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;

		const envMax = Number(process.env.NAKATA_KEEPALIVE_MAX_PINGS);
		this.maxPings = !Number.isNaN(envMax) && envMax >= 0
			? envMax
			: deps.maxPings ?? DEFAULT_MAX_CONSECUTIVE_PINGS;

		const envMinChars = Number(process.env.NAKATA_KEEPALIVE_MIN_CHARS);
		this.minPromptChars = !Number.isNaN(envMinChars) && envMinChars >= 0
			? envMinChars
			: deps.minPromptChars ?? DEFAULT_MIN_PROMPT_CHARS;
	}

	/**
	 * Arm the keepalive timer. Call when a turn completes and the agent goes idle.
	 */
	arm(): void {
		this.disarm();
		this.scheduleNext();
	}

	/**
	 * Disarm the keepalive timer and abort any in-flight ping. Call on user input or turn start.
	 */
	disarm(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.activeAbort !== null) {
			this.activeAbort.abort();
			this.activeAbort = null;
		}
		this.consecutivePings = 0;
	}

	/**
	 * Dispose resources completely.
	 */
	dispose(): void {
		this.disarm();
	}

	/**
	 * Number of pings successfully dispatched during current idle period.
	 */
	get pingCount(): number {
		return this.consecutivePings;
	}

	private scheduleNext(): void {
		if (this.maxPings <= 0 || this.consecutivePings >= this.maxPings) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.executePing();
		}, this.intervalMs);
		// Unref timer in Node/Bun so it never prevents clean process exit
		if (typeof this.timer?.unref === "function") {
			this.timer.unref();
		}
	}

	/**
	 * Execute a single keepalive ping if preconditions are met.
	 */
	async executePing(): Promise<boolean> {
		// While a provider response is streaming (busy, no tool executing) a ping
		// would overlap the active request: skip, but reschedule so the chain
		// survives — a single skipped tick used to kill the keepalive for the
		// rest of the idle period. While a tool is executing (long build, test,
		// fetch) the prompt-cache TTL is exactly what is at risk: ping through.
		if (this.deps.isBusy() && !(this.deps.isToolRunning?.() ?? false)) {
			this.deps.onPing?.("skipped", "provider_streaming");
			if (this.consecutivePings < this.maxPings) this.scheduleNext();
			return false;
		}
		if (this.consecutivePings >= this.maxPings) {
			this.deps.onPing?.("skipped", "max_pings_reached");
			return false;
		}

		const provider = this.deps.getProvider();
		if (!provider || typeof provider.completeSync !== "function") {
			this.deps.onPing?.("skipped", "no_provider");
			return false;
		}

		const snapshot = this.deps.getSnapshot?.();
		const model = snapshot?.model ?? this.deps.getModel();
		const systemPrompt = snapshot?.systemPrompt ?? this.deps.getSystemPrompt();
		const messages = snapshot?.messages ?? this.deps.getMessages();
		const tools = snapshot?.tools ?? this.deps.getTools();
		const reasoningEffort = snapshot?.reasoningEffort ?? this.deps.getReasoningEffort?.();

		// Prompt caching is only beneficial when there is an established conversation history
		if (messages.length < 2) {
			this.deps.onPing?.("skipped", "insufficient_messages");
			return false;
		}

		// Check prompt size threshold
		const approxSize = systemPrompt.length + JSON.stringify(messages).length;
		if (approxSize < this.minPromptChars) {
			this.deps.onPing?.("skipped", "below_min_chars");
			return false;
		}

		// Build ping messages: ensure the last message is a user message
		const last = messages[messages.length - 1];
		const pingMessages: ConversationMessage[] = last?.type === "user"
			? [...messages]
			: [...messages, { type: "user", content: " " }];

		const ac = new AbortController();
		this.activeAbort = ac;
		const timeoutId = setTimeout(() => ac.abort(), KEEPALIVE_TIMEOUT_MS);
		if (typeof timeoutId?.unref === "function") timeoutId.unref();

		try {
			await provider.completeSync({
				model,
				systemPrompt,
				messages: pingMessages,
				tools,
				maxTokens: 1,
				temperature: this.deps.getTemperature?.(),
				...(reasoningEffort ? { reasoningEffort } : {}),
				toolChoice: "none",
				signal: ac.signal,
				isKeepalive: true,
				cacheSessionId: this.deps.getCacheSessionId?.(),
			});
			clearTimeout(timeoutId);
			if (this.activeAbort === ac) this.activeAbort = null;
			this.consecutivePings++;
			this.deps.onPing?.("sent", `ping_${this.consecutivePings}`);
			// Schedule the next keepalive ping if within limit
			if (this.consecutivePings < this.maxPings) {
				this.scheduleNext();
			}
			return true;
		} catch (err: unknown) {
			clearTimeout(timeoutId);
			if (this.activeAbort === ac) this.activeAbort = null;
			const isAbort = (err instanceof Error && err.name === "AbortError") || ac.signal.aborted;
			if (isAbort) {
				this.deps.onPing?.("aborted", "user_or_timeout");
			} else {
				this.deps.onPing?.("error", err instanceof Error ? err.message : String(err));
			}
			return false;
		}
	}
}
