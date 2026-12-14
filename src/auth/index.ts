// Auth subsystem: OAuth 2.0 Authorization Code + PKCE against a configurable
// gateway (nakata.app repoint). Endpoints are read from env with stub defaults.

export {
	base64url,
	computeCodeChallenge,
	generateCodeVerifier,
	generateState,
} from "./pkce.ts";
export {
	buildAuthorizeUrl,
	exchangeCode,
	isOAuthConfigured,
	loadOAuthConfig,
	oauthGatewayBaseUrl,
	refreshAccessToken,
	type OAuthConfig,
	type TokenResponse,
} from "./oauth.ts";
export {
	clearTokens,
	fromTokenResponse,
	getValidAccessToken,
	isExpired,
	loadTokens,
	readStoredAccessToken,
	saveTokens,
	type StoredTokens,
} from "./store.ts";
export { loginWithLoopback, openInBrowser, type LoginOptions } from "./login.ts";
