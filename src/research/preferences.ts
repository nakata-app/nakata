import { accountGatewayBaseUrl } from "../account/service.ts";
import { getValidAccessToken } from "../auth/store.ts";
import { runtimeHome } from "../profile/runtime.ts";

export interface ResearchPreferences {
	standard: boolean;
	enhanced: boolean;
}

export async function syncResearchPreferences(
	preferences: ResearchPreferences,
	opts: { home?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: boolean; reason?: string }> {
	const home = opts.home ?? runtimeHome();
	const token = await getValidAccessToken({ home });
	if (!token) return { ok: false, reason: "auth_required" };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(10_000, opts.timeoutMs ?? 2500)));
	try {
		const response = await (opts.fetchImpl ?? fetch)(
			accountGatewayBaseUrl(home).replace(/\/$/, "") + "/research/preferences",
			{
				method: "POST",
				headers: { authorization: "Bearer " + token, "content-type": "application/json" },
				body: JSON.stringify(preferences),
				signal: controller.signal,
			},
		);
		return response.ok ? { ok: true } : { ok: false, reason: "http_" + response.status };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message.slice(0, 120) : "network_error" };
	} finally {
		clearTimeout(timer);
	}
}
