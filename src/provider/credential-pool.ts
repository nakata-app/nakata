import { withFallback } from "../agent/fallback.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";

class CredentialPoolProvider implements LLMProvider {
	readonly type: LLMProvider["type"];
	readonly model: string;

	constructor(private readonly providers: LLMProvider[]) {
		if (providers.length === 0) throw new Error("credential pool is empty");
		this.type = providers[0].type;
		this.model = providers[0].model;
	}

	// Priority order, not round-robin: the first credential is always tried
	// first, and later credentials only serve as fallback when the primary
	// fails cleanly (e.g. 429 rate limit). This keeps a time-limited key as
	// the primary and a budget-capped key as the reserve, instead of rotating
	// the starting credential and burning the reserve budget on every other
	// request.
	private chain(): LLMProvider {
		return withFallback(this.providers);
	}

	complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		return this.chain().complete(request);
	}

	completeSync(request: CompletionRequest): Promise<string> {
		return this.chain().completeSync(request);
	}

	async healthCheck(): Promise<boolean> {
		for (const provider of this.providers) {
			if (await provider.healthCheck()) return true;
		}
		return false;
	}

	listModels(): Promise<string[]> {
		return this.providers[0].listModels();
	}
}

export function withCredentialPool(providers: LLMProvider[]): LLMProvider {
	if (providers.length === 1) return providers[0];
	return new CredentialPoolProvider(providers);
}
