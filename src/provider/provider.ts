// The ONE provider interface. Every provider (OpenAI/DeepSeek/MiniMax/custom)
// implements this one abstraction. A turn may run against several of them: the
// fallback chain (agent/fallback.ts) is itself an LLMProvider that fronts an
// ordered list, so failover is transparent to the engine.
import type {
	CompletionEvent,
	CompletionRequest,
	ProviderType,
} from "../types/core.ts";

/** What a transport can actually carry on the wire. Declared per provider
 * so callers (e.g. vision fallback routing) can decide before sending. */
export interface ProviderTransportCapabilities {
	text: boolean;
	images: boolean;
	tools: boolean;
	streaming: boolean;
	/** Whether token usage is reported by the wire protocol. */
	usage: "reported" | "estimated" | "unknown";
}

export interface LLMProvider {
	readonly type: ProviderType;
	readonly model: string;
	/** Explicit wire capabilities. Optional only for backwards-compatible
	 * providers that have not declared them yet. */
	readonly capabilities?: ProviderTransportCapabilities;
	/** Stream a completion, yields events as they arrive. */
	complete(request: CompletionRequest): AsyncGenerator<CompletionEvent>;
	/** Non-streaming convenience, returns the final text. */
	completeSync(request: CompletionRequest): Promise<string>;
	/** Is the provider configured and reachable? */
	healthCheck(): Promise<boolean>;
	/** List available models. */
	listModels(): Promise<string[]>;
}
