// OAuth token persistence. Tokens live in <runtimeHome>/.svelka/auth.json with
// owner-only permissions and atomic replacement.
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import {
	loadOAuthConfig,
	refreshAccessToken,
	type TokenResponse,
	validateOAuthEndpointUrl,
} from "./oauth.ts";

export interface StoredTokens {
	access_token: string;
	refresh_token?: string;
	expires_at: number;
	token_type?: string;
	scope?: string;
	gateway_base_url?: string;
}

const EXPIRY_SKEW_MS = 60_000;
const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_TOKEN_CHARS = 64 * 1024;
const MAX_METADATA_CHARS = 8 * 1024;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function authDir(home: string): string {
	assertNoSymlinkAncestors(home, "auth state");
	const dir = resolveNakataStateDir(resolve(home));
	assertNoSymlinkAncestors(dir, "auth state");
	return dir;
}

function safeNonEmptyString(value: unknown, maxLen: number): string | undefined {
	if (typeof value !== "string" || !value.trim() || value.length > maxLen) {
		return undefined;
	}
	if (CONTROL_CHARS_RE.test(value)) return undefined;
	return value;
}

function parseStoredTokens(value: unknown): StoredTokens | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const accessToken = safeNonEmptyString(raw.access_token, MAX_TOKEN_CHARS);
	if (accessToken === undefined) return null;
	if (
		typeof raw.expires_at !== "number" ||
		!Number.isFinite(raw.expires_at) ||
		raw.expires_at < 0
	)
		return null;
	const refreshToken =
		raw.refresh_token === undefined
			? undefined
			: safeNonEmptyString(raw.refresh_token, MAX_TOKEN_CHARS);
	if (raw.refresh_token !== undefined && refreshToken === undefined) return null;
	const tokenType =
		raw.token_type === undefined
			? undefined
			: safeNonEmptyString(raw.token_type, MAX_METADATA_CHARS);
	if (raw.token_type !== undefined && tokenType === undefined) return null;
	if (
		raw.scope !== undefined &&
		(typeof raw.scope !== "string" ||
			raw.scope.length > MAX_METADATA_CHARS ||
			CONTROL_CHARS_RE.test(raw.scope))
	)
		return null;
	let gatewayBaseUrl: string | undefined;
	if (raw.gateway_base_url !== undefined) {
		const candidate = safeNonEmptyString(raw.gateway_base_url, MAX_METADATA_CHARS);
		if (candidate === undefined) return null;
		try {
			validateOAuthEndpointUrl(candidate, "gateway_base_url");
		} catch {
			return null;
		}
		gatewayBaseUrl = candidate;
	}
	return {
		access_token: accessToken,
		expires_at: raw.expires_at,
		...(refreshToken ? { refresh_token: refreshToken } : {}),
		...(tokenType ? { token_type: tokenType } : {}),
		...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
		...(gatewayBaseUrl ? { gateway_base_url: gatewayBaseUrl } : {}),
	};
}

export function fromTokenResponse(r: TokenResponse, now: number): StoredTokens {
	return {
		access_token: r.access_token,
		refresh_token: r.refresh_token,
		expires_at: r.expires_in ? now + r.expires_in * 1000 : 0,
		token_type: r.token_type,
		scope: r.scope,
	};
}

function assertSafeAuthDir(dir: string): void {
	assertNoSymlinkAncestors(dir, "auth state");
	let existed = false;
	try {
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`refusing to use symlink or non-directory auth state path: ${dir}`);
		}
		existed = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (!existed) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	assertNoSymlinkAncestors(dir, "auth state");
	const postStat = lstatSync(dir);
	if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
		throw new Error(`refusing to use symlink or non-directory auth state path: ${dir}`);
	}
}

export function saveTokens(
	tokens: StoredTokens,
	home: string = runtimeHome(),
): void {
	const dir = authDir(home);
	const path = join(dir, "auth.json");
	const validated = parseStoredTokens(tokens);
	if (!validated) throw new Error("refusing to persist invalid OAuth token state");
	assertSafeAuthDir(dir);
	try {
		const existing = lstatSync(path);
		if (existing.isSymbolicLink() || !existing.isFile() || (existing.mode & 0o077) !== 0) {
			throw new Error(`refusing to overwrite symlink or non-regular auth file: ${path}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	const tmpPath = join(dir, `.auth.json.${randomBytes(12).toString("hex")}.tmp`);
	const payload = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
	if (payload.length > MAX_AUTH_FILE_BYTES) {
		throw new Error("refusing to persist oversized OAuth token state");
	}
	const openFlags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);
	let fd: number | undefined;
	try {
		fd = openSync(tmpPath, openFlags, 0o600);
		fchmodSync(fd, 0o600);
		let offset = 0;
		while (offset < payload.length) {
			const written = writeSync(fd, payload, offset, payload.length - offset);
			if (written <= 0) throw new Error("short auth state write");
			offset += written;
		}
		closeSync(fd);
		fd = undefined;
		assertNoSymlinkAncestors(dir, "auth state");
		const postDir = lstatSync(dir);
		if (postDir.isSymbolicLink() || !postDir.isDirectory()) {
			throw new Error(`refusing to use symlink or non-directory auth state path: ${dir}`);
		}
		try {
			const postExisting = lstatSync(path);
			if (postExisting.isSymbolicLink() || !postExisting.isFile() || (postExisting.mode & 0o077) !== 0) {
				throw new Error(`refusing to overwrite symlink or non-regular auth file: ${path}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		renameSync(tmpPath, path);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
		try {
			unlinkSync(tmpPath);
		} catch {
			/* ignore cleanup errors */
		}
		throw error;
	}
}

export function loadTokens(home: string = runtimeHome()): StoredTokens | null {
	let fd: number | undefined;
	try {
		const dir = authDir(home);
		const path = join(dir, "auth.json");
		const dirStat = lstatSync(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_AUTH_FILE_BYTES || (stat.mode & 0o077) !== 0) {
			return null;
		}
		const openFlags =
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(path, openFlags);
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.size > MAX_AUTH_FILE_BYTES || (fdStat.mode & 0o077) !== 0) return null;
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(16 * 1024);
		let total = 0;
		for (;;) {
			const toRead = Math.min(scratch.length, MAX_AUTH_FILE_BYTES + 1 - total);
			const bytesRead = readSync(fd, scratch, 0, toRead, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_AUTH_FILE_BYTES) return null;
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		const text = Buffer.concat(chunks, total).toString("utf8");
		return parseStoredTokens(JSON.parse(text) as unknown);
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
	}
}

export function clearTokens(home: string = runtimeHome()): void {
	try {
		const dir = authDir(home);
		const path = join(dir, "auth.json");
		const dirStat = lstatSync(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
		const stat = lstatSync(path);
		if (stat.isDirectory()) return;
		if (stat.isFile() || stat.isSymbolicLink()) {
			unlinkSync(path);
		}
	} catch {
		/* best-effort */
	}
}

export function readStoredAccessToken(
	home: string = runtimeHome(),
): string | null {
	return loadTokens(home)?.access_token ?? null;
}

export function readStoredGatewayBaseUrl(
	home: string = runtimeHome(),
): string | null {
	return loadTokens(home)?.gateway_base_url ?? null;
}

export function isExpired(tokens: StoredTokens, now: number): boolean {
	return tokens.expires_at > 0 && now >= tokens.expires_at - EXPIRY_SKEW_MS;
}

export async function getValidAccessToken(opts?: {
	home?: string;
	now?: number;
	refresh?: (refreshToken: string) => Promise<TokenResponse>;
}): Promise<string | null> {
	const home = opts?.home ?? runtimeHome();
	const now = opts?.now ?? Date.now();
	const tokens = loadTokens(home);
	if (!tokens) return null;
	if (!isExpired(tokens, now)) return tokens.access_token;
	if (!tokens.refresh_token) return tokens.access_token;

	const doRefresh =
		opts?.refresh ??
		((refreshToken: string) =>
			refreshAccessToken(loadOAuthConfig(), refreshToken));
	try {
		const response = await doRefresh(tokens.refresh_token);
		const updated = fromTokenResponse(response, now);
		if (!updated.refresh_token) updated.refresh_token = tokens.refresh_token;
		if (!updated.token_type) updated.token_type = tokens.token_type;
		if (!updated.scope) updated.scope = tokens.scope;
		updated.gateway_base_url = tokens.gateway_base_url;
		saveTokens(updated, home);
		return updated.access_token;
	} catch (err) {
		process.stderr.write(
			`[auth] token refresh failed (run /login to re-authenticate): ${
				err instanceof Error ? err.message : String(err)
			}\n`,
		);
		return tokens.access_token;
	}
}
