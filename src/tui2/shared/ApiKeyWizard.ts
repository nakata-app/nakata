// First-run API key onboarding wizard (native ANSI — no React/Ink).

import { hasCredentials, isLocalOllamaBaseUrl } from "../../provider/index.ts";
import { type ProviderType, saveKeystoreKey } from "../../provider/keystore.ts";
import {
	fetchOllamaTags,
	type OllamaTagModel,
	type TagsFetchLike,
} from "../../provider/ollama-tags.ts";
import type { ParsedKey } from "../../termio/parse-keypress.ts";
import type { ProviderConfig } from "../../types/core.ts";
import {
	ANSI,
	drawBox,
	type PromptStep,
	printableText,
	runNativePrompt,
	style,
} from "./native-prompt.ts";

export interface LocalOllamaDetection {
	base: string;
	models: string[];
	recommendedModel?: string;
}

export interface ApiKeyWizardResult {
	provider: ProviderType;
	key?: string;
	model?: string;
	ollamaBase?: string;
}

export interface ApiKeyOption {
	id: ProviderType;
	label: string;
	description: string;
	envVar: string;
	isLocal?: boolean;
}

export const ONBOARDING_PROVIDERS: ApiKeyOption[] = [
	{
		id: "openrouter",
		label: "OpenRouter",
		description: "Recommended · 100+ LLMs & free models",
		envVar: "OPENROUTER_API_KEY",
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		description: "Fast inference & lowest cost",
		envVar: "DEEPSEEK_API_KEY",
	},
	{
		id: "anthropic",
		label: "Anthropic Claude",
		description: "Claude 3.7 / 3.5 Sonnet",
		envVar: "ANTHROPIC_API_KEY",
	},
	{
		id: "openai",
		label: "OpenAI",
		description: "GPT-4o, o1, o3",
		envVar: "OPENAI_API_KEY",
	},
	{
		id: "ollama",
		label: "Ollama",
		description: "Local & offline (runs on localhost:11434)",
		envVar: "",
		isLocal: true,
	},
	{
		id: "gemini",
		label: "Google Gemini",
		description: "Free tier & Gemini Flash/Pro (aistudio.google.com)",
		envVar: "GEMINI_API_KEY",
	},
];

const LOCAL_OLLAMA_PROBE_TIMEOUT_MS = 600;
const CODING_OLLAMA_RE = /coder|codellama|codestral|devstral|starcoder/i;
const GENERAL_OLLAMA_RE = /qwen|deepseek|llama|gemma|mistral|phi/i;

/** Pick the strongest pulled non-cloud local Ollama model (prefers coding models). */
export function pickPreferredLocalOllamaModel(
	models: ReadonlyArray<Pick<OllamaTagModel, "name">>,
): string | undefined {
	const local = models
		.map((m) => m.name.trim())
		.filter((name) => name.length > 0 && !name.endsWith(":cloud"));
	if (local.length === 0) return undefined;
	const chosen =
		local.find((name) => CODING_OLLAMA_RE.test(name)) ??
		local.find((name) => GENERAL_OLLAMA_RE.test(name)) ??
		local[0]!;
	return chosen.startsWith("ollama/") ? chosen : `ollama/${chosen}`;
}

/** Fast bounded probe for a running local Ollama daemon during first-run setup. */
export async function probeLocalOllama(opts?: {
	base?: string;
	env?: Record<string, string | undefined>;
	fetchImpl?: TagsFetchLike;
	timeoutMs?: number;
}): Promise<LocalOllamaDetection | null> {
	const result = await fetchOllamaTags({
		base: opts?.base,
		env: opts?.env,
		fetchImpl: opts?.fetchImpl,
		timeoutMs: opts?.timeoutMs ?? LOCAL_OLLAMA_PROBE_TIMEOUT_MS,
	});
	if (!result) return null;
	const localModels = result.models
		.map((m) => m.name)
		.filter((name) => !name.endsWith(":cloud"));
	return {
		base: result.base,
		models: localModels,
		recommendedModel: pickPreferredLocalOllamaModel(result.models),
	};
}

export function shouldShowApiKeyWizard(
	config: ProviderConfig,
	env: NodeJS.ProcessEnv = process.env,
	stdin: { isTTY?: boolean } = process.stdin,
	stdout: { isTTY?: boolean } = process.stdout,
): boolean {
	if (
		env.CI === "true" ||
		env.NAKATA_SKIP_ONBOARDING === "1" ||
		env.SVELKA_SKIP_ONBOARDING === "1"
	) {
		return false;
	}
	if (!stdin.isTTY || !stdout.isTTY) return false;
	if (hasCredentials(config)) return false;
	if (config.type === "ollama" && isLocalOllamaBaseUrl(config.baseUrl)) return false;
	return true;
}

export interface ApiKeyWizardState {
	step: "select" | "input_key";
	selectedIndex: number;
	keyValue: string;
	error: string | null;
	localOllama: LocalOllamaDetection | null;
}

export function createApiKeyWizardState(
	localOllama: LocalOllamaDetection | null = null,
): ApiKeyWizardState {
	const ollamaIndex = ONBOARDING_PROVIDERS.findIndex((p) => p.isLocal);
	const defaultIndex =
		localOllama?.recommendedModel && ollamaIndex >= 0 ? ollamaIndex : 0;
	return {
		step: "select",
		selectedIndex: defaultIndex,
		keyValue: "",
		error: null,
		localOllama,
	};
}

function selectOption(
	state: ApiKeyWizardState,
	index: number,
): PromptStep<ApiKeyWizardState, ApiKeyWizardResult | null> {
	if (index === ONBOARDING_PROVIDERS.length) {
		return { kind: "done", result: null };
	}
	const opt = ONBOARDING_PROVIDERS[index];
	if (!opt) return { kind: "continue", state };
	if (opt.isLocal) {
		return {
			kind: "done",
			result: {
				provider: "ollama",
				...(state.localOllama?.recommendedModel
					? { model: state.localOllama.recommendedModel }
					: {}),
				...(state.localOllama?.base ? { ollamaBase: state.localOllama.base } : {}),
			},
		};
	}
	return {
		kind: "continue",
		state: {
			...state,
			step: "input_key",
			selectedIndex: index,
			keyValue: "",
			error: null,
		},
	};
}

export function stepApiKeyWizard(
	state: ApiKeyWizardState,
	key: ParsedKey,
	saveKey: (provider: ProviderType, key: string) => void = saveKeystoreKey,
): PromptStep<ApiKeyWizardState, ApiKeyWizardResult | null> {
	const totalOptions = ONBOARDING_PROVIDERS.length + 1;
	if (key.ctrl && key.name === "c") {
		return { kind: "done", result: null };
	}
	const input = printableText(key);

	if (state.step === "select") {
		if (key.name === "escape") {
			return { kind: "done", result: null };
		}
		if (key.name === "up" || input === "k") {
			return {
				kind: "continue",
				state: {
					...state,
					selectedIndex:
						(state.selectedIndex - 1 + totalOptions) % totalOptions,
				},
			};
		}
		if (key.name === "down" || input === "j") {
			return {
				kind: "continue",
				state: {
					...state,
					selectedIndex: (state.selectedIndex + 1) % totalOptions,
				},
			};
		}
		const digit = Number.parseInt(input, 10);
		if (!Number.isNaN(digit) && digit >= 1 && digit <= totalOptions) {
			return selectOption(state, digit - 1);
		}
		if (key.name === "return" || key.name === "enter") {
			return selectOption(state, state.selectedIndex);
		}
		return { kind: "continue", state };
	}

	// step === "input_key"
	if (key.name === "escape") {
		return {
			kind: "continue",
			state: {
				...state,
				step: "select",
				keyValue: "",
				error: null,
			},
		};
	}
	if (key.name === "return" || key.name === "enter") {
		const trimmed = state.keyValue.trim();
		if (trimmed.length === 0) {
			return {
				kind: "continue",
				state: { ...state, error: "API key cannot be empty." },
			};
		}
		const selected = ONBOARDING_PROVIDERS[state.selectedIndex];
		if (selected) {
			try {
				saveKey(selected.id, trimmed);
				return {
					kind: "done",
					result: { provider: selected.id, key: trimmed },
				};
			} catch (err) {
				return {
					kind: "continue",
					state: {
						...state,
						error:
							err instanceof Error
								? err.message
								: "Failed to save key to ~/.nakata/keys.json",
					},
				};
			}
		}
		return { kind: "continue", state };
	}
	if (key.name === "backspace" || key.name === "delete") {
		return {
			kind: "continue",
			state: { ...state, keyValue: state.keyValue.slice(0, -1), error: null },
		};
	}
	const text = input.replace(/[\r\n]/g, "");
	if (text.length > 0) {
		return {
			kind: "continue",
			state: { ...state, keyValue: state.keyValue + text, error: null },
		};
	}
	return { kind: "continue", state };
}

export function renderApiKeyWizard(
	state: ApiKeyWizardState,
	columns = 100,
): string[] {
	const totalOptions = ONBOARDING_PROVIDERS.length + 1;
	const selectedProvider = ONBOARDING_PROVIDERS[state.selectedIndex];
	const lines: string[] = [
		style("Nakata · Setup AI Provider", ANSI.bold, ANSI.cyan),
		"",
	];

	if (state.step === "select") {
		const subtitle = state.localOllama?.recommendedModel
			? `Local Ollama ready (${state.localOllama.recommendedModel.replace(/^ollama\//, "")}) — press Enter for free local use, or pick an API provider:`
			: "No API key found. Pick a local model or API provider (60s setup):";
		lines.push(style(subtitle, ANSI.gray), "");
		for (let idx = 0; idx < ONBOARDING_PROVIDERS.length; idx++) {
			const opt = ONBOARDING_PROVIDERS[idx]!;
			const isCursor = idx === state.selectedIndex;
			const head = `${isCursor ? "❯ " : "  "}[${idx + 1}] ${opt.label.padEnd(18)}`;
			const left = isCursor ? style(head, ANSI.bold, ANSI.cyan) : head;
			let desc = ` · ${opt.description}`;
			let descStyle: string = ANSI.gray;
			if (opt.isLocal && state.localOllama) {
				if (state.localOllama.recommendedModel) {
					const shortModel = state.localOllama.recommendedModel.replace(/^ollama\//, "");
					desc = ` · ✓ running (${state.localOllama.models.length} local model${state.localOllama.models.length === 1 ? "" : "s"}: ${shortModel})`;
					descStyle = ANSI.green;
				} else {
					desc = " · running on localhost:11434 (run 'ollama pull qwen2.5-coder')";
				}
			}
			lines.push(`${left}${style(desc, descStyle)}`);
		}
		const skipCursor = state.selectedIndex === ONBOARDING_PROVIDERS.length;
		const skipHead = `${skipCursor ? "❯ " : "  "}[${totalOptions}] ${"Skip for now".padEnd(18)}`;
		const skipLeft = skipCursor ? style(skipHead, ANSI.bold, ANSI.cyan) : skipHead;
		lines.push(
			`${skipLeft}${style(" · Configure later via /key or /model", ANSI.gray)}`,
			"",
			style("↑/↓ or number keys · Enter selects · Esc skips", ANSI.gray),
		);
	} else {
		lines.push(
			`${style(`Configuring ${selectedProvider?.label ?? ""}`, ANSI.bold, ANSI.cyan)}${style(" (keys are stored locally in ~/.nakata/keys.json with 0600 mode)", ANSI.gray)}`,
			"",
		);
		const masked =
			state.keyValue.length === 0
				? "(paste key here)"
				: state.keyValue.length <= 4
					? state.keyValue
					: state.keyValue.slice(0, 4) +
						"•".repeat(Math.min(state.keyValue.length - 4, 32));
		lines.push(
			`Paste your ${selectedProvider?.envVar || "API key"}: ${style(masked, state.keyValue.length > 0 ? ANSI.green : ANSI.gray)}`,
			"",
		);
		if (state.error) {
			lines.push(style(`❌ ${state.error}`, ANSI.red), "");
		}
		lines.push(
			style("Enter confirms · Esc goes back · Ctrl+C exits", ANSI.gray),
		);
	}

	return drawBox(lines, {
		borderStyle: "round",
		borderColor: ANSI.cyan,
		paddingX: 2,
		paddingY: 1,
		maxWidth: columns,
	});
}

export async function showApiKeyWizard(
	_initialConfig: ProviderConfig,
): Promise<ApiKeyWizardResult | null> {
	const localOllama = await probeLocalOllama();
	return await runNativePrompt<ApiKeyWizardState, ApiKeyWizardResult | null>({
		initialState: createApiKeyWizardState(localOllama),
		render: renderApiKeyWizard,
		onKey: (state, key) => stepApiKeyWizard(state, key),
		onErrorResult: () => null,
	});
}
