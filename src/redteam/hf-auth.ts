import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type HfTokenSource =
	| "HF_TOKEN"
	| "HUGGINGFACE_HUB_TOKEN"
	| "HUGGING_FACE_HUB_TOKEN"
	| "HUGGINGFACE_TOKEN"
	| "token-file";

export interface HfTokenResolution {
	token?: string;
	source?: HfTokenSource;
	path?: string;
}

function clean(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function expand(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return isAbsolute(path) ? path : resolve(path);
}

export function hfTokenFilePath(
	env: NodeJS.ProcessEnv = process.env,
	home = homedir(),
): string {
	const explicit = clean(env.HF_TOKEN_PATH);
	if (explicit) return expand(explicit, home);
	const hfHome = clean(env.HF_HOME);
	if (hfHome) return join(expand(hfHome, home), "token");
	const xdg = clean(env.XDG_CACHE_HOME);
	if (xdg) return join(expand(xdg, home), "huggingface", "token");
	return join(home, ".cache", "huggingface", "token");
}

function envToken(env: NodeJS.ProcessEnv): HfTokenResolution {
	const entries: Array<[HfTokenSource, string | undefined]> = [
		["HF_TOKEN", env.HF_TOKEN],
		["HUGGINGFACE_HUB_TOKEN", env.HUGGINGFACE_HUB_TOKEN],
		["HUGGING_FACE_HUB_TOKEN", env.HUGGING_FACE_HUB_TOKEN],
		["HUGGINGFACE_TOKEN", env.HUGGINGFACE_TOKEN],
	];
	for (const [source, value] of entries) {
		const token = clean(value);
		if (token) return { token, source };
	}
	return {};
}

export function resolveHfToken(
	env: NodeJS.ProcessEnv = process.env,
	options: {
		home?: string;
		readFile?: (path: string) => string;
	} = {},
): HfTokenResolution {
	const fromEnv = envToken(env);
	if (fromEnv.token) return fromEnv;

	const home = options.home ?? homedir();
	const path = hfTokenFilePath(env, home);
	const readFile = options.readFile ?? ((file: string) => readFileSync(file, "utf8"));
	try {
		const token = clean(readFile(path));
		if (token) return { token, source: "token-file", path };
	} catch {
		// Missing/unreadable token cache is equivalent to being logged out.
	}
	return {};
}
