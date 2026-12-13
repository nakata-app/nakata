import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { nakataEnv, setNakataEnv } from "../compat/nakata-env.ts";
import { ensureNakataHomeStorage, nakataStateHome } from "../compat/nakata-storage.ts";

export interface ActiveProfile {
	name: string;
	root: string;
	runtimeHome: string;
	workspace: string;
	model: string;
	provider?: string;
	fallbackModels: string[];
	credentialKeys: Record<string, string[]>;
}

interface ProfileFile {
	workspace?: unknown;
	model?: unknown;
	provider?: unknown;
	fallbackModels?: unknown;
	credentialEnv?: unknown;
}

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
let activeProfile: ActiveProfile | null = null;

export function runtimeHome(): string {
	return nakataEnv("RUNTIME_HOME")?.trim() || homedir();
}

export function profileMemoryNamespace(): string {
	const name = nakataEnv("PROFILE")?.trim();
	return name ? `sessions:${name}` : "sessions";
}

/** null means no profile is active; [] means an active profile deliberately has
 * no credential pool for this provider, so global provider keys stay hidden. */
export function profileCredentialKeys(provider: string): string[] | null {
	if (!activeProfile) return null;
	return activeProfile.credentialKeys[provider] ?? [];
}

export function profileNameFromArgv(
	argv: string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	const i = argv.indexOf("--profile");
	const raw = i === -1 ? nakataEnv("PROFILE", env) : argv[i + 1];
	if (i !== -1 && (!raw || raw.startsWith("-"))) {
		throw new Error("--profile requires a profile name");
	}
	if (!raw) return null;
	const name = raw.trim().toLowerCase();
	if (!PROFILE_NAME.test(name)) {
		throw new Error(
			"invalid profile name: use 1-64 lowercase letters, digits, '-' or '_'",
		);
	}
	return name;
}

export function resolveProfile(
	name: string,
	profilesDir: string =
		nakataEnv("PROFILES_DIR") ?? join(nakataStateHome(homedir()), "profiles"),
): ActiveProfile {
	if (!PROFILE_NAME.test(name)) throw new Error(`invalid profile name '${name}'`);
	const root = join(profilesDir, name);
	const file = join(root, "profile.json");
	let parsed: ProfileFile;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8")) as ProfileFile;
	} catch (err) {
		throw new Error(
			`cannot load profile '${name}' from ${file}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`profile '${name}' must be a JSON object`);
	}
	if (typeof parsed.workspace !== "string" || !parsed.workspace.trim()) {
		throw new Error(`profile '${name}' requires a workspace`);
	}
	const workspace = isAbsolute(parsed.workspace)
		? resolve(parsed.workspace)
		: resolve(root, parsed.workspace);
	if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
		throw new Error(`profile '${name}' workspace is not a directory: ${workspace}`);
	}
	if (typeof parsed.model !== "string" || !parsed.model.trim()) {
		throw new Error(`profile '${name}' requires a non-empty model`);
	}
	if (parsed.provider !== undefined && (typeof parsed.provider !== "string" || !parsed.provider.trim())) {
		throw new Error(`profile '${name}' provider must be a non-empty string`);
	}
	if (parsed.fallbackModels !== undefined && (!Array.isArray(parsed.fallbackModels) || !parsed.fallbackModels.every((v) => typeof v === "string" && v.trim()))) {
		throw new Error(`profile '${name}' fallbackModels must contain model names`);
	}
	const credentialKeys: Record<string, string[]> = {};
	if (parsed.credentialEnv !== undefined) {
		if (!parsed.credentialEnv || typeof parsed.credentialEnv !== "object" || Array.isArray(parsed.credentialEnv)) {
			throw new Error(`profile '${name}' credentialEnv must be an object`);
		}
		for (const [provider, value] of Object.entries(parsed.credentialEnv as Record<string, unknown>)) {
			if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && ENV_NAME.test(v))) {
				throw new Error(`profile '${name}' credentialEnv.${provider} must contain environment variable names`);
			}
			const keys = value.flatMap((envName) => {
				const key = process.env[envName];
				return key ? [key] : [];
			});
			if (keys.length !== value.length) {
				const missing = value.filter((envName) => !process.env[envName]);
				throw new Error(`profile '${name}' missing credential environment: ${missing.join(", ")}`);
			}
			credentialKeys[provider] = [...new Set(keys)];
		}
	}
	return {
		name,
		root,
		runtimeHome: join(root, "home"),
		workspace,
		model: parsed.model.trim(),
		...(typeof parsed.provider === "string" ? { provider: parsed.provider.trim().toLowerCase() } : {}),
		fallbackModels: Array.isArray(parsed.fallbackModels)
			? [...new Set(parsed.fallbackModels.map((v) => (v as string).trim()))]
			: [],
		credentialKeys,
	};
}

export function activateProfileFromArgv(
	argv: string[] = process.argv.slice(2),
): ActiveProfile | null {
	const name = profileNameFromArgv(argv);
	if (!name) return null;
	const profile = resolveProfile(name);
	activeProfile = profile;
	ensureNakataHomeStorage(profile.runtimeHome);
	setNakataEnv("PROFILE", profile.name);
	setNakataEnv("RUNTIME_HOME", profile.runtimeHome);
	setNakataEnv("MCP_HOME", profile.runtimeHome);
	setNakataEnv("MODEL", profile.model);
	setNakataEnv("PROVIDER", profile.provider);
	if (profile.fallbackModels.length > 0) {
		setNakataEnv("FALLBACK_MODELS", profile.fallbackModels.join(","));
	} else {
		setNakataEnv("FALLBACK_MODELS", undefined);
	}
	process.chdir(profile.workspace);
	return profile;
}
