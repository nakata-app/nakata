// OAuth 2.0 Authorization Code + PKCE flow against a configurable gateway (via env).
import { generateState } from "./pkce.ts";

export interface OAuthConfig {
	authorizeUrl: string;
	tokenUrl: string;
	clientId: string;
	redirectUri: string;
	scopes: string[];
}

export interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	/** Lifetime of the access token in seconds. */
	expires_in?: number;
	token_type?: string;
	scope?: string;
}

const TOKEN_TIMEOUT_MS = 20_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_ACCESS_TOKEN_CHARS = 64 * 1024;
const MAX_REFRESH_TOKEN_CHARS = 64 * 1024;
const MAX_METADATA_CHARS = 8 * 1024;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f]/g;
const ANSI_ESCAPE_RE =
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069]/g;

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/** Validate an OAuth/gateway endpoint URL: no control characters, no embedded
 *  credentials, https: required except for exact loopback http: endpoints. */
export function validateOAuthEndpointUrl(raw: string, label: string): URL {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error(`${label} must be a non-empty URL`);
	}
	if (CONTROL_CHARS_RE.test(raw)) {
		throw new Error(`${label} must not contain control characters`);
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`${label} is not a valid URL`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error(`${label} must not contain embedded credentials`);
	}
	if (parsed.protocol === "https:") {
		if (!parsed.hostname) {
			throw new Error(`${label} must include a hostname`);
		}
		return parsed;
	}
	if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
		return parsed;
	}
	throw new Error(
		`${label} must use https: (or http: only for loopback 127.0.0.1/localhost/::1)`,
	);
}

/** Infer the inference endpoint represented by an OAuth login. */
export function oauthGatewayBaseUrl(_config: OAuthConfig): string | undefined {
	const rawExplicit = process.env.SVELKA_GATEWAY_BASE_URL;
	if (rawExplicit !== undefined && rawExplicit.trim() !== "") {
		if (CONTROL_CHARS_RE.test(rawExplicit)) return undefined;
		const explicit = rawExplicit.trim();
		try {
			validateOAuthEndpointUrl(explicit, "SVELKA_GATEWAY_BASE_URL");
			return explicit;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export const NAKATA_GO_GATEWAY_BASE_URL = "https://nakata.app/cli-v1";
const NAKATA_GO_GATEWAY_RE = /^https:\/\/(?:[\w-]+\.)?nakata\.app\/cli-v1(?:\/|$)/i;

export function isNakataGoGatewayUrl(url: string | null | undefined): boolean {
	return typeof url === "string" && NAKATA_GO_GATEWAY_RE.test(url.trim());
}

export function resolveNakataGoModelWindow(
	model: string | undefined,
	gatewayUrl?: string | null,
): { contextWindow: number; compactThreshold: number } | undefined {
	if (!model) return undefined;
	const gw = gatewayUrl ?? process.env.SVELKA_GATEWAY_BASE_URL?.trim();
	if (!isNakataGoGatewayUrl(gw)) return undefined;
	const normalized = model.trim().toLowerCase();
	if (
		normalized === "deepseek-v4-flash" ||
		normalized === "deepseek-v4.1-flash" ||
		normalized === "deepseek/deepseek-v4.1-flash-1214"
	) {
		return { contextWindow: 1_048_576, compactThreshold: 280_000 };
	}
	return undefined;
}

export function loadNakataGoOAuthConfig(): OAuthConfig {
	return {
		authorizeUrl: "https://nakata.app/cli-authorize",
		tokenUrl: "https://nakata.app/cli-token",
		clientId: "nakata-cli",
		redirectUri:
			process.env.SVELKA_OAUTH_REDIRECT_URI ?? "http://127.0.0.1:8765/callback",
		scopes: ["inference", "offline_access"],
	};
}

export function loadOAuthConfig(): OAuthConfig {
	return {
		authorizeUrl: process.env.SVELKA_OAUTH_AUTHORIZE_URL?.trim() ?? "",
		tokenUrl: process.env.SVELKA_OAUTH_TOKEN_URL?.trim() ?? "",
		clientId: process.env.SVELKA_OAUTH_CLIENT_ID?.trim() ?? "nakata-cli",
		redirectUri:
			process.env.SVELKA_OAUTH_REDIRECT_URI ?? "http://127.0.0.1:8765/callback",
		scopes: (process.env.SVELKA_OAUTH_SCOPES ?? "inference offline_access")
			.split(/\s+/)
			.filter(Boolean),
	};
}

export function isOAuthConfigured(): boolean {
	const cfg = loadOAuthConfig();
	return Boolean(cfg.authorizeUrl && cfg.tokenUrl && cfg.clientId);
}

export function buildAuthorizeUrl(
	config: OAuthConfig,
	codeChallenge: string,
	state: string = generateState(),
): { url: string; state: string } {
	const u = validateOAuthEndpointUrl(config.authorizeUrl, "authorizeUrl");
	u.searchParams.set("response_type", "code");
	u.searchParams.set("client_id", config.clientId);
	u.searchParams.set("redirect_uri", config.redirectUri);
	u.searchParams.set("scope", config.scopes.join(" "));
	u.searchParams.set("code_challenge", codeChallenge);
	u.searchParams.set("code_challenge_method", "S256");
	u.searchParams.set("state", state);
	return { url: u.toString(), state };
}

// The token endpoint may echo submitted secrets in vendor error fields. Raw
// bodies therefore remain hidden unless the operator explicitly opts in.
export function authDebugBody(text: string): string {
	if (process.env.SVELKA_AUTH_DEBUG !== "1") {
		return " (set SVELKA_AUTH_DEBUG=1 to log the response body)";
	}
	const sanitized = text
		.replace(ANSI_ESCAPE_RE, "")
		.replace(BIDI_OVERRIDE_RE, "")
		.replace(CONTROL_CHARS_GLOBAL_RE, "")
		.slice(0, 300);
	return `: ${sanitized}`;
}

function boundedOptionalString(
	value: unknown,
	field: string,
	max: number,
): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		CONTROL_CHARS_RE.test(value)
	) {
		throw new Error(`token endpoint response has invalid ${field}`);
	}
	return value;
}

function parseTokenResponse(value: unknown): TokenResponse {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("token endpoint response must be a JSON object");
	}
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.access_token !== "string" ||
		!raw.access_token.trim() ||
		raw.access_token.length > MAX_ACCESS_TOKEN_CHARS ||
		CONTROL_CHARS_RE.test(raw.access_token)
	) {
		throw new Error("token endpoint response has invalid access_token");
	}
	if (
		raw.expires_in !== undefined &&
		(typeof raw.expires_in !== "number" ||
			!Number.isFinite(raw.expires_in) ||
			!Number.isSafeInteger(raw.expires_in) ||
			raw.expires_in < 0)
	) {
		throw new Error("token endpoint response has invalid expires_in");
	}
	const refreshToken = boundedOptionalString(
		raw.refresh_token,
		"refresh_token",
		MAX_REFRESH_TOKEN_CHARS,
	);
	const tokenType = boundedOptionalString(
		raw.token_type,
		"token_type",
		MAX_METADATA_CHARS,
	);
	let scope: string | undefined;
	if (raw.scope !== undefined) {
		if (
			typeof raw.scope !== "string" ||
			raw.scope.length > MAX_METADATA_CHARS ||
			CONTROL_CHARS_RE.test(raw.scope)
		) {
			throw new Error("token endpoint response has invalid scope");
		}
		scope = raw.scope;
	}
	return {
		access_token: raw.access_token,
		...(refreshToken ? { refresh_token: refreshToken } : {}),
		...(raw.expires_in !== undefined
			? { expires_in: Number(raw.expires_in) }
			: {}),
		...(tokenType ? { token_type: tokenType } : {}),
		...(scope !== undefined ? { scope } : {}),
	};
}

async function readBoundedText(response: Response): Promise<string> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
		throw new Error("token endpoint response too large");
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_TOKEN_RESPONSE_BYTES) {
				await reader.cancel("token endpoint response too large");
				throw new Error("token endpoint response too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

async function postForm(
	url: string,
	body: Record<string, string>,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	const validatedUrl = validateOAuthEndpointUrl(url, "tokenUrl");
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
	const abortFromCaller = (): void => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abortFromCaller, { once: true });
	try {
		const res = await fetch(validatedUrl.toString(), {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: new URLSearchParams(body).toString(),
			signal: controller.signal,
		});
		const text = await readBoundedText(res);
		if (!res.ok) {
			throw new Error(`token endpoint ${res.status}${authDebugBody(text)}`);
		}
		let value: unknown;
		try {
			value = JSON.parse(text) as unknown;
		} catch {
			throw new Error(`token endpoint returned non-JSON${authDebugBody(text)}`);
		}
		return parseTokenResponse(value);
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abortFromCaller);
	}
}

export function exchangeCode(
	config: OAuthConfig,
	code: string,
	codeVerifier: string,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	return postForm(
		config.tokenUrl,
		{
			grant_type: "authorization_code",
			code,
			redirect_uri: config.redirectUri,
			client_id: config.clientId,
			code_verifier: codeVerifier,
		},
		signal,
	);
}

export function refreshAccessToken(
	config: OAuthConfig,
	refreshToken: string,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	return postForm(
		config.tokenUrl,
		{
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: config.clientId,
		},
		signal,
	);
}

export { computeCodeChallenge, generateCodeVerifier } from "./pkce.ts";
