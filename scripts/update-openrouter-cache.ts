// Refresh picker metadata from public prices. No inference, API key or routing changes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../src/profile/runtime.ts";
import { cacheQuote, type EndpointPrice } from "../src/provider/cache-price.ts";
import { atomicWriteFile } from "../src/utils/atomic-write.ts";

const path = join(runtimeHome(), ".nakata", "custom-providers.json");
const original = readFileSync(path, "utf8");
const config = JSON.parse(original);
const date = new Date().toISOString().slice(0, 10);
const requests = new Map<string, Promise<EndpointPrice[]>>();
for (const name of Object.keys(config.providers)) {
	const provider = config.providers[name];
	if (provider.baseUrl !== "https://openrouter.ai/api/v1" || !provider.modelProviders) continue;
	const quotes: Record<string, unknown> = {};
	for (const model of provider.models) {
		const primary = provider.modelProviders[model]?.order?.[0];
		if (!primary || !/^[\w.-]+\/[\w.-]+$/.test(model)) continue;
		if (!requests.has(model)) {
			requests.set(model, fetch(`https://openrouter.ai/api/v1/models/${model}/endpoints`, {
				signal: AbortSignal.timeout(10000),
			}).then(async (res) => {
				if (!res.ok) throw new Error(`${model}: HTTP ${res.status}`);
				const { data } = await res.json() as { data: { endpoints: EndpointPrice[] } };
				if (!data.endpoints?.length) throw new Error(`No endpoints for ${model}`);
				return data.endpoints;
			}));
		}
		const quote = cacheQuote(await requests.get(model)!, primary,
			Math.min(provider.contextWindow ?? 0, 1_000_000), date);
		if (quote) quotes[model] = quote;
		console.log(name, model, primary, quote?.read ?? "unknown", quote?.minimum);
	}
	provider.cacheQuotes = quotes;
}
if (readFileSync(path, "utf8") !== original) throw new Error("Configuration changed during refresh");
const updated = JSON.stringify(config, null, 2) + "\n";
if (updated !== original) atomicWriteFile(path, updated);
