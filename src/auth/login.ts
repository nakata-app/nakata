// Interactive login: PKCE Authorization Code flow with a loopback redirect.
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { computeCodeChallenge, generateCodeVerifier } from "./pkce.ts";
import {
	buildAuthorizeUrl,
	exchangeCode,
	oauthGatewayBaseUrl,
	type OAuthConfig,
	validateOAuthEndpointUrl,
} from "./oauth.ts";
import { fromTokenResponse, saveTokens, type StoredTokens } from "./store.ts";
import { persistResearchPreferences } from "../config/settings.ts";

const MAX_CALLBACK_URL_LENGTH = 32 * 1024;
const CALLBACK_SECURITY_HEADERS: Record<string, string> = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": "default-src 'none'",
	Connection: "close",
};

/** Constant-time state comparison via SHA-256 digests so comparison timing
 *  never leaks state length or prefix matches. */
export function safeStateEqual(a: string, b: string): boolean {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const digestA = createHash("sha256").update(a, "utf8").digest();
	const digestB = createHash("sha256").update(b, "utf8").digest();
	return timingSafeEqual(digestA, digestB);
}

/** Best-effort: open a URL in the platform browser without invoking a command shell. */
export function openInBrowser(url: string): boolean {
	let safeUrl: string;
	try {
		if (typeof url !== "string" || url.startsWith("-")) return false;
		safeUrl = validateOAuthEndpointUrl(url, "browser URL").toString();
	} catch {
		return false;
	}
	const cmd =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "rundll32.exe"
				: "xdg-open";
	const args =
		process.platform === "win32"
			? ["url.dll,FileProtocolHandler", safeUrl]
			: [safeUrl];
	try {
		const child = spawn(cmd, args, { stdio: "ignore", detached: true });
		child.on("error", () => {
			/* ignore async spawn failures (e.g. ENOENT); URL is also printed */
		});
		child.unref();
		return true;
	} catch {
		/* the URL is printed too; the user can open it manually */
		return false;
	}
}

export interface LoginOptions {
	openBrowser?: (url: string) => void;
	timeoutMs?: number;
	home?: string;
	now?: number;
	signal?: AbortSignal;
	onAuthorizeUrl?: (url: string) => void;
	gatewayBaseUrl?: string;
}

export async function loginWithLoopback(
	config: OAuthConfig,
	opts: LoginOptions = {},
): Promise<StoredTokens> {
	if (opts.signal?.aborted) throw new Error("aborted");
	const timeoutMs = opts.timeoutMs ?? 300_000;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
		throw new Error("OAuth login timeout must be a positive safe integer");
	}
	validateOAuthEndpointUrl(config.authorizeUrl, "authorizeUrl");
	validateOAuthEndpointUrl(config.tokenUrl, "tokenUrl");
	if (typeof config.redirectUri !== "string" || /[\u0000-\u001f\u007f]/.test(config.redirectUri)) {
		throw new Error("OAuth loopback redirect URI must not contain control characters");
	}

	const redirect = new URL(config.redirectUri);
	if (redirect.protocol !== "http:") {
		throw new Error("OAuth loopback redirect URI must use http:");
	}
	if (redirect.username !== "" || redirect.password !== "") {
		throw new Error("OAuth loopback redirect URI must not contain embedded credentials");
	}
	const port = Number(redirect.port || "80");
	const host = redirect.hostname;
	const callbackPath = redirect.pathname || "/callback";

	if (
		host !== "127.0.0.1" &&
		host !== "::1" &&
		host !== "[::1]" &&
		host !== "localhost"
	) {
		throw new Error(
			`OAuth redirect host must be loopback (127.0.0.1/localhost/::1), got "${host}"`,
		);
	}
	const listenHost = host === "[::1]" ? "::1" : host;
	const baseHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

	const verifier = generateCodeVerifier();
	const challenge = computeCodeChallenge(verifier);
	const { url, state } = buildAuthorizeUrl(config, challenge);

	const code = await new Promise<string>((resolve, reject) => {
		const server = createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
			try {
				if (req.method !== "GET") {
					res.writeHead(405, {
						...CALLBACK_SECURITY_HEADERS,
						Allow: "GET",
						"Content-Type": "text/plain; charset=utf-8",
					});
					res.end("method not allowed");
					return;
				}
				const rawUrl = req.url ?? "/";
				if (rawUrl.length > MAX_CALLBACK_URL_LENGTH) {
					res.writeHead(414, {
						...CALLBACK_SECURITY_HEADERS,
						"Content-Type": "text/plain; charset=utf-8",
					});
					res.end("uri too long");
					return;
				}
				const reqUrl = new URL(rawUrl, `http://${baseHost}:${port}`);
				if (reqUrl.pathname !== callbackPath) {
					res.writeHead(404, {
						...CALLBACK_SECURITY_HEADERS,
						"Content-Type": "text/plain; charset=utf-8",
					});
					res.end("not found");
					return;
				}
				const gotState = reqUrl.searchParams.get("state");
				// State is checked before ANY terminal callback condition. Otherwise a
				// local process can abort an in-progress login using ?error=... without
				// knowing the CSRF nonce.
				if (gotState === null || !safeStateEqual(gotState, state)) {
					res.writeHead(400, {
						...CALLBACK_SECURITY_HEADERS,
						"Content-Type": "text/plain; charset=utf-8",
					});
					res.end("state mismatch");
					return;
				}
				const err = reqUrl.searchParams.get("error");
				if (err) {
					res.writeHead(400, {
						...CALLBACK_SECURITY_HEADERS,
						"Content-Type": "text/plain; charset=utf-8",
					});
					respondAndFinish(res, "authorization failed", reject, new Error("authorization denied by provider"));
					return;
				}
				const gotCode = reqUrl.searchParams.get("code");
				if (!gotCode || gotCode.length > 16 * 1024) {
					res.writeHead(400, {
						...CALLBACK_SECURITY_HEADERS,
						"Content-Type": "text/plain; charset=utf-8",
					});
					respondAndFinish(res, "missing or invalid code", reject, new Error("callback missing or invalid authorization code"));
					return;
				}
				res.writeHead(200, {
					...CALLBACK_SECURITY_HEADERS,
					"Content-Type": "text/html; charset=utf-8",
				});
				respondAndFinish(
					res,
					"<html><body><h2>Nakata login complete.</h2><p>You can close this tab.</p></body></html>",
					resolve,
					gotCode,
				);
			} catch (error) {
				res.writeHead(500, {
					...CALLBACK_SECURITY_HEADERS,
					"Content-Type": "text/plain; charset=utf-8",
				});
				respondAndFinish(
					res,
					"error",
					reject,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		});

		const timeout = setTimeout(() => {
			finish(reject, new Error("login timed out"));
		}, timeoutMs);

		let settled = false;
		const onAbort = (): void => finish(reject, new Error("aborted"));
		function finish<T>(fn: (value: T) => void, value: T): void {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			opts.signal?.removeEventListener("abort", onAbort);
			server.close();
			server.closeAllConnections?.();
			fn(value);
		}
		function respondAndFinish<T>(
			res: { end(chunk: string, cb?: () => void): void; once(event: string, cb: () => void): void },
			body: string,
			fn: (value: T) => void,
			value: T,
		): void {
			const done = (): void => finish(fn, value);
			res.once("close", done);
			res.end(body, done);
		}

		server.on("error", (error) => finish(reject, error));
		server.listen(port, listenHost, () => {
			opts.onAuthorizeUrl?.(url);
			(opts.openBrowser ?? openInBrowser)(url);
		});
		opts.signal?.addEventListener("abort", onAbort, { once: true });
	});

	const tokenResponse = await exchangeCode(config, code, verifier, opts.signal);
	const stored = fromTokenResponse(tokenResponse, opts.now ?? Date.now());
	stored.gateway_base_url = opts.gatewayBaseUrl ?? oauthGatewayBaseUrl(config);
	saveTokens(stored, opts.home);
	if (
		typeof tokenResponse.research_standard === "boolean" &&
		typeof tokenResponse.research_enhanced === "boolean"
	) {
		persistResearchPreferences({
			standard: tokenResponse.research_standard,
			enhanced: tokenResponse.research_enhanced,
		}, opts.home);
	}
	return stored;
}
