// Explicit account-managed provider credential provisioning.
import { getValidAccessToken } from "../auth/store.ts";
import { accountGatewayBaseUrl } from "./service.ts";

export type ProvisionFetchImpl = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body: string;
		signal?: AbortSignal;
	},
) => Promise<{
	status: number;
	ok: boolean;
	json: () => Promise<unknown>;
}>;

export type ProvisionResult =
	| { ok: true }
	| { ok: false; error: string };

const MAX_PROVIDER_CHARS = 128;
const MAX_KEY_CHARS = 64 * 1024;
const MAX_ERROR_CHARS = 1_000;

function trustedProvisionUrl(value: string): string | null {
	try {
		const url = new URL(value);
		const loopback =
			url.hostname === "127.0.0.1" ||
			url.hostname === "::1" ||
			url.hostname === "localhost";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
			return null;
		}
		return url.toString();
	} catch {
		return null;
	}
}

function safeError(value: unknown, secrets: string[]): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	let out = value.slice(0, MAX_ERROR_CHARS);
	for (const secret of secrets) {
		if (secret) out = out.split(secret).join("[REDACTED]");
	}
	return out;
}

export async function provisionProviderCredential(
	provider: string,
	apiKey: string,
	opts?: {
		home?: string;
		fetchImpl?: ProvisionFetchImpl;
		url?: string;
	},
): Promise<ProvisionResult> {
	const providerName = provider.trim();
	if (!providerName || providerName.length > MAX_PROVIDER_CHARS) {
		return { ok: false, error: "Invalid provider name." };
	}
	if (!apiKey.trim() || apiKey.length > MAX_KEY_CHARS) {
		return { ok: false, error: "Invalid provider credential." };
	}
	const token = await getValidAccessToken(
		opts?.home ? { home: opts.home } : undefined,
	);
	if (!token) {
		return {
			ok: false,
			error: "Not signed in. Run /login before provisioning an account-managed credential.",
		};
	}
	const rawUrl =
		opts?.url ??
		`${accountGatewayBaseUrl(opts?.home).replace(/\/$/, "")}/provider-credentials`;
	const endpoint = trustedProvisionUrl(rawUrl);
	if (!endpoint) {
		return {
			ok: false,
			error: "Refusing to send credentials to an insecure account gateway URL.",
		};
	}
	const fetchImpl =
		opts?.fetchImpl ?? (globalThis.fetch as unknown as ProvisionFetchImpl);
	let response: Awaited<ReturnType<ProvisionFetchImpl>>;
	try {
		response = await fetchImpl(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ provider: providerName, api_key: apiKey }),
			signal: AbortSignal.timeout(20_000),
		});
	} catch (error) {
		const detail = safeError(
			error instanceof Error ? error.message : String(error),
			[token, apiKey],
		);
		return {
			ok: false,
			error: `Network error reaching the account gateway${detail ? `: ${detail}` : "."}`,
		};
	}
	if (!response.ok) {
		let detail = `HTTP ${response.status}`;
		try {
			const body = (await response.json()) as unknown;
			if (body && typeof body === "object" && !Array.isArray(body)) {
				const raw = body as Record<string, unknown>;
				const nested =
					raw.error && typeof raw.error === "object" && !Array.isArray(raw.error)
						? (raw.error as Record<string, unknown>).message
						: undefined;
				const message = safeError(nested ?? raw.message, [token, apiKey]);
				if (message) detail = message;
			}
		} catch {
			/* keep HTTP status */
		}
		return { ok: false, error: detail };
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return {
			ok: false,
			error: "Account gateway returned an unreadable response.",
		};
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, error: "Account gateway did not confirm provisioning." };
	}
	const raw = body as Record<string, unknown>;
	if (raw.ok !== true) {
		const errorObj =
			raw.error && typeof raw.error === "object" && !Array.isArray(raw.error)
				? (raw.error as Record<string, unknown>)
				: undefined;
		return {
			ok: false,
			error:
				safeError(errorObj?.message, [token, apiKey]) ??
				"Account gateway did not confirm provisioning.",
		};
	}
	return { ok: true };
}
