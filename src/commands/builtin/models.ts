import type { LocalCommand } from "../types.ts";
import {
	modelCatalog,
	modelCatalogDisplayName,
	detectProviderType,
	providerDisplayLabel,
	resolveProviderConfig,
	createProvider,
	gatewayBaseUrl,
	PRIMARY_KEY_ENV,
} from "../../provider/index.ts";
import type { ProviderType } from "../../types/core.ts";

// Provider label is single-sourced from the provider module (providerDisplayLabel)
// so /models, the model-switch message, and error attribution never drift.
function providerLabel(type: string): string {
	return providerDisplayLabel(type);
}

// The env var that holds a provider's key. Single source of truth is
// PRIMARY_KEY_ENV in the provider module, so /models never drifts from what
// the provider actually reads (the old hand-copied switch missed xai, zenith,
// moonshot, openrouter, ... and fell back to a wrong "SVELKA_PROVIDER_KEY").
function keyEnvVar(type: string): string {
	return PRIMARY_KEY_ENV[type as ProviderType] ?? "OPENAI_API_KEY";
}

export const modelsCommand: LocalCommand = {
	type: "local",
	name: "models",
	description:
		"List all available models grouped by provider. --check probes each provider live (costs credits).",
	async execute(input, _ctx) {
		const checkMode = input.args.includes("--check");
		const jsonMode = input.args.includes("--json");
		const models = modelCatalog();

		const groupOrder: string[] = [];
		const groups = new Map<string, string[]>();
		for (const model of models) {
			const type = detectProviderType(model);
			if (!groups.has(type)) {
				groups.set(type, []);
				groupOrder.push(type);
			}
			groups.get(type)!.push(model);
		}

		// Desktop reads this static snapshot through the headless CLI. Keep it
		// intentionally local: no provider probe, gateway request, or key value.
		if (jsonMode) {
			return {
				content: JSON.stringify(
					groupOrder.map((type) => {
						const typeModels = groups.get(type)!;
						const cfg = resolveProviderConfig(typeModels[0]);
						return {
							provider: type,
							label: providerLabel(type),
							baseUrl: cfg.baseUrl ?? null,
							keyEnv: keyEnvVar(type),
							keySet: Boolean(cfg.apiKey),
							models: typeModels,
						};
					}),
				),
			};
		}

		// Gateway mode: the server decides what this account's plan offers, so the
		// list comes from GET <gateway>/models, not the local catalog. Providers
		// with a personal key in the env still show below as BYOK (a fork could
		// remove this branch anyway; the real gate is server-side).
		const gatewayBase = gatewayBaseUrl();
		if (gatewayBase && !checkMode) {
			const lines: string[] = ["Nakata models (gateway)", ""];
			try {
				const { readStoredAccessToken } = await import("../../auth/store.ts");
				const token = readStoredAccessToken();
				const resp = await fetch(`${gatewayBase.replace(/\/$/, "")}/models`, {
					headers: token ? { Authorization: `Bearer ${token}` } : {},
				});
				if (resp.ok) {
					const data = (await resp.json()) as {
						data?: { id: string }[];
						plan?: string;
					};
					lines.push(
						`Plan: ${data.plan ?? "unknown"}  (${gatewayBase})`,
					);
					for (const m of data.data ?? []) lines.push(`    ${m.id}`);
				} else {
					const bodyText = (await resp.text()).slice(0, 120);
					lines.push(`Gateway model list failed: HTTP ${resp.status} ${bodyText}`);
				}
			} catch (err) {
				lines.push(
					`Gateway unreachable: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			// BYOK: any provider whose key is present in the env stays usable
			// directly (bypasses the gateway, billed to the user's own key). List the
			// provider's catalog models too — a gateway account still sees every
			// directly-keyed model (e.g. OLLAMA_API_KEYS -> ollama/glm-5.3-flash)
			// even though the gateway /models payload only covers the plan models.
			const byok: string[] = [];
			const seen = new Set<string>();
			for (const model of modelCatalog()) {
				const type = detectProviderType(model);
				if (seen.has(type)) continue;
				seen.add(type);
				const cfg = resolveProviderConfig(model);
				if (!cfg.apiKey) continue;
				byok.push(`  ${providerLabel(type)} (${keyEnvVar(type)})`);
				for (const m of modelCatalog()) {
					if (detectProviderType(m) !== type) continue;
					byok.push(`      ${modelCatalogDisplayName(m)}`);
				}
			}
			if (byok.length > 0) {
				lines.push("", "BYOK (with your own key, no gateway):", ...byok);
			}
			return { content: lines.join("\n").trimEnd() };
		}

		const lines: string[] = ["Nakata models", ""];

		if (!checkMode) {
			// Static table: no network, instant.
			for (const type of groupOrder) {
				const typeModels = groups.get(type)!;
				const cfg = resolveProviderConfig(typeModels[0]);
				const keyStatus = cfg.apiKey ? "key set" : "key missing";
				const baseUrl = cfg.baseUrl ?? "(default)";
				lines.push(`${providerLabel(type)} [${type}]`);
				lines.push(`  base: ${baseUrl}`);
				lines.push(`  auth: ${keyStatus}  (${keyEnvVar(type)})`);
				for (const m of typeModels) {
					lines.push(`    ${modelCatalogDisplayName(m)}`);
				}
				lines.push("");
			}
			lines.push(
				"Run /models --check to probe each provider live (costs credits).",
			);
		} else {
			// Live probe: one minimal 1-token call per unique provider type.
			lines.push("Live provider check (1-token probe per provider)...");
			lines.push("");

			for (const type of groupOrder) {
				const typeModels = groups.get(type)!;
				const cfg = resolveProviderConfig(typeModels[0]);
				const baseUrl = cfg.baseUrl ?? "(default)";
				const label = providerLabel(type);

				if (!cfg.apiKey) {
					lines.push(label);
					lines.push(`  base: ${baseUrl}`);
					lines.push(`  status: key missing  (${keyEnvVar(type)})`);
					for (const m of typeModels) {
						lines.push(`    ${modelCatalogDisplayName(m)}`);
					}
					lines.push("");
					continue;
				}

				let statusLabel: string;
				try {
					const provider = createProvider({ ...cfg, maxTokens: 1 });
					await provider.completeSync({
						model: cfg.model,
						systemPrompt: "",
						messages: [{ type: "user", content: "hi" }],
						tools: [],
						maxTokens: 1,
					});
					statusLabel = "accessible";
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					// Extract HTTP status code if present (e.g. "429", "401").
					const codeMatch = msg.match(/\b([45]\d{2})\b/);
					const code = codeMatch ? codeMatch[1] : null;
					// Trim to a short one-liner (strip newlines, cap at 80 chars).
					const shortMsg = msg.replace(/\n[\s\S]*/m, "").slice(0, 80);
					statusLabel = code
						? `ERROR ${code} ${shortMsg}`
						: `ERROR ${shortMsg}`;
				}

				lines.push(label);
				lines.push(`  base: ${baseUrl}`);
				lines.push(`  status: ${statusLabel}`);
				for (const m of typeModels) {
					lines.push(`    ${m}`);
				}
				lines.push("");
			}
		}

		return { content: lines.join("\n").trimEnd() };
	},
};
