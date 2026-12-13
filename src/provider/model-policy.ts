export type WireEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

const VALID_EFFORT_LEVELS = new Set<WireEffort>(["low", "medium", "high", "xhigh", "max", "ultracode"]);

export function resolveRuntimeEffort(
	raw = process.env.NAKATA_EFFORT ?? process.env.SVELKA_EFFORT,
): WireEffort | undefined {
	const value = raw?.trim().toLowerCase();
	return value && VALID_EFFORT_LEVELS.has(value as WireEffort) ? value as WireEffort : undefined;
}

export function defaultModelEffort(model: string): "low" | undefined {
	const tail = model.toLowerCase().split("/").pop() ?? "";
	return tail.startsWith("deepseek-v4") ? "low" : undefined;
}

const ZEUS_GENERATION_BACK: Record<string, string> = {
	"glm-5.3": "glm-5.2", "ollama/glm-5.3": "ollama/glm-5.2",
	"glm-5.2": "glm-5.0", "ollama/glm-5.2": "ollama/glm-5.0",
	"refuseless/glm-5.3-abliterated": "refuseless/glm-5.3-flash-abliterated",
	"refuseless/abliterated-model-large-v2": "refuseless/abliterated-model-large-flash",
	"experiential/glm-5.3": "experiential/glm-5.3-flash",
	"gpt-6-astra": "gpt-6-luna", "gpt-6-sol": "gpt-6-luna",
	"gpt-5.6-sol": "gpt-5.5", "gpt-5.6-terra": "gpt-5.5", "gpt-5.6-luna": "gpt-5.5", "gpt-5.6": "gpt-5.5",
	"claude-opus-5": "claude-haiku-5-5", "claude-fable-5-1": "claude-haiku-5-5",
	"claude-sonnet-5": "claude-haiku-4.5",
	"deepseek-v4-pro": "deepseek-flash",
	"ollama/deepseek-v4-pro": "ollama/deepseek-v4.1-flash", "ollama/deepseek-v4-flash": "ollama/deepseek-v4.1-flash",
	"gemini-4-argon": "gemini-4-hydrogen", "gemini-4-hydrogen": "gemini-3.8-flash", "gemini-3.5-pro": "gemini-3.5-flash",
	"kimi-k3": "kimi-k2.6", "ollama/kimi-k3": "ollama/kimi-k2.6",
};

export function resolveZeusWorkerModel(mainModel: string, env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.SVELKA_ZEUS_MODEL?.trim();
	if (explicit) return explicit;
	const small = env.SVELKA_SMALL_FAST_MODEL?.trim();
	if (small) return small;
	const lower = mainModel.toLowerCase();
	if (ZEUS_GENERATION_BACK[lower]) return ZEUS_GENERATION_BACK[lower]!;
	const bare = lower.replace(/^ollama\//, "");
	if (ZEUS_GENERATION_BACK[bare]) return `ollama/${ZEUS_GENERATION_BACK[bare]}`;
	return mainModel;
}
