import type { LLMProvider } from "./provider.ts";

const WARMUP_TIMEOUT_MS = 15_000;

/**
 * Fire-and-forget model warmup. It must never outlive a short startup window:
 * a provider that stalls must not leave a hidden request consuming quota or
 * keeping resources alive behind the user's real first turn.
 */
export function warmUpModel(
	provider: Pick<LLMProvider, "completeSync">,
	model: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (isWarmupDisabled(env)) return Promise.resolve();
	return provider
		.completeSync({
			model,
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 1,
			temperature: 0,
			toolChoice: "none",
			signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
		})
		.then(
			() => undefined,
			() => undefined,
		);
}

export function isWarmupDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.SVELKA_NO_WARMUP ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "off";
}
