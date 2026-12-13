import type { ProviderType } from "../types/core.ts";

export const PRIMARY_KEY_ENV: Partial<Record<ProviderType, string>> = {
	deepseek: "DEEPSEEK_API_KEY", minimax: "MINIMAX_API_KEY", anthropic: "ANTHROPIC_API_KEY",
	glm: "ZAI_API_KEY", evren: "EVREN_API_KEY", experiential: "EXPL_API_KEY", refuseless: "REFUSELESS_API_KEY", gemini: "GEMINI_API_KEY", openrouter: "OPENROUTER_API_KEY",
	orcarouter: "ORCAROUTER_API_KEY",
	moonshot: "MOONSHOT_API_KEY", ollama: "OLLAMA_API_KEY", nvidia: "NVIDIA_API_KEY",
	cloudflare: "CLOUDFLARE_API_TOKEN", zenith: "ZENITH_API_KEY", xai: "XAI_API_KEY",
	groq: "GROQ_API_KEY", tokenlab: "TOKENLAB_API_KEY", openai: "OPENAI_API_KEY", custom: "OPENAI_API_KEY",
};

const PROVIDER_KEY_VARS: Partial<Record<ProviderType, string[]>> = {
	deepseek: ["DEEPSEEK_API_KEYS", "DEEPSEEK_API_KEY"],
	minimax: ["MINIMAX_API_KEYS", "MINIMAX_API_KEY"],
	anthropic: ["ANTHROPIC_API_KEYS", "ANTHROPIC_API_KEY"],
	glm: ["ZAI_API_KEYS", "GLM_API_KEYS", "ZAI_API_KEY", "GLM_API_KEY"],
	evren: ["EVREN_API_KEYS", "EVREN_API_KEY"],
	experiential: ["EXPL_API_KEYS", "EXPL_API_KEY"],
	refuseless: ["REFUSELESS_API_KEYS", "REFUSELESS_API_KEY"],
	gemini: ["GEMINI_API_KEYS", "GEMINI_API_KEY"],
	openrouter: ["OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"],
	orcarouter: ["ORCAROUTER_API_KEYS", "ORCAROUTER_API_KEY"],
	moonshot: ["MOONSHOT_API_KEYS", "MOONSHOT_API_KEY"],
	ollama: ["OLLAMA_API_KEYS", "OLLAMA_API_KEY"],
	nvidia: ["NVIDIA_API_KEYS", "NVIDIA_API_KEY"],
	cloudflare: ["CLOUDFLARE_API_TOKENS", "CLOUDFLARE_API_TOKEN"],
	zenith: ["ZENITH_API_KEYS", "ZENITH_API_KEY"],
	xai: ["XAI_API_KEYS", "XAI_API_KEY"],
	groq: ["GROQ_API_KEYS", "GROQ_API_KEY"],
	tokenlab: ["TOKENLAB_API_KEYS", "TOKENLAB_API_KEY"],
	oauth: [],
	openai: ["OPENAI_API_KEYS", "OPENAI_API_KEY"],
	custom: ["OPENAI_API_KEYS", "OPENAI_API_KEY"],
};

export function splitCredentialKeys(raw: string | undefined): string[] {
	if (!raw) return [];
	return [...new Set(raw.split(",").map(key => key.trim()).filter(Boolean))];
}

export function credentialEnvKeys(type: ProviderType, env: NodeJS.ProcessEnv = process.env): string[] {
	const keys: string[] = [];
	for (const name of PROVIDER_KEY_VARS[type] ?? PROVIDER_KEY_VARS.custom!) keys.push(...splitCredentialKeys(env[name]));
	return [...new Set(keys)];
}
