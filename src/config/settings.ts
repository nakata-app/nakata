// Nakata settings cascade.
//
// Trust model:
//   user settings / explicit CLI flags / managed policy are operator-controlled;
//   project and project-local settings are repository content and therefore
//   untrusted until the operator explicitly opts in with
//   NAKATA_TRUST_PROJECT_SETTINGS=1 (legacy SVELKA_TRUST_PROJECT_SETTINGS also works).
//
// Untrusted project settings may tune presentation/model behavior and ADD deny
// rules, but they may not execute hooks/plugins, weaken permission/sandbox
// policy, inject process env/provider endpoints, or enable advisor processes.

import { existsSync, mkdirSync, readFileSync, statSync, type BigIntStats } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { legacySvelkaStateHome, nakataStateHome } from "../compat/nakata-storage.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import type { PermissionMode } from "../permission/types.ts";

const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;
const MAX_SETTINGS_CACHE_ENTRIES = 64;

interface FileCacheEntry {
	sig: string;
	data: Record<string, unknown>;
}

interface MergedSettingsCacheEntry {
	sig: string;
	settings: Record<string, unknown>;
}

const settingsFileCache = new Map<string, FileCacheEntry>();
const mergedSettingsCache = new Map<string, MergedSettingsCacheEntry>();

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V): void {
	if (map.has(key)) map.delete(key);
	else if (map.size >= MAX_SETTINGS_CACHE_ENTRIES) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

function safeBigIntStat(path: string): BigIntStats | null {
	try {
		return statSync(path, { bigint: true });
	} catch {
		return null;
	}
}

function formatStatSig(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function cloneJsonValue(v: unknown): unknown {
	if (v === null || typeof v !== "object") return v;
	if (Array.isArray(v)) {
		const len = v.length;
		for (let i = 0; i < len; i++) {
			const item = v[i];
			if (item !== null && typeof item === "object") {
				const out = v.slice();
				for (let j = i; j < len; j++) {
					const el = out[j];
					if (el !== null && typeof el === "object") out[j] = cloneJsonValue(el);
				}
				return out;
			}
		}
		return v.slice();
	}
	const src = v as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(src)) {
		const val = src[key];
		out[key] = val !== null && typeof val === "object" ? cloneJsonValue(val) : val;
	}
	return out;
}

/** Clear in-memory stat-validated settings caches. */
export function clearSettingsCache(): void {
	settingsFileCache.clear();
	mergedSettingsCache.clear();
}

export interface Settings {
	model?: string;
	permissions?: {
		mode?: PermissionMode;
		allow?: string[];
		deny?: string[];
		ask?: string[];
		rules?: {
			pathRules?: Array<{ pattern: string; action: string }>;
			shellRules?: Array<{ pattern: string; action: string }>;
			toolRules?: Array<{ tool: string; action: string }>;
		};
		[key: string]: unknown;
	};
	hooks?: Record<string, unknown>;
	tools?: { enabled?: string[]; disabled?: string[] };
	sandbox?: { enabled?: boolean; type?: string };
	shadow?: {
		enabled?: boolean;
		autoCapture?: boolean;
		maxShadows?: number;
		maxTotalShadows?: number;
		maxTokensPerShadow?: number;
		maxMsPerShadow?: number;
		divergenceKillThreshold?: number;
		model?: string;
	};
	tui?: {
		theme?: string;
		vim?: boolean;
		mouseMode?: "select" | "full" | "copy" | "off";
		skipUpdatePrompt?: boolean;
	};
	env?: Record<string, string>;
	providers?: Record<string, unknown>;
	plugins?: Array<string | { id?: string; path?: string; enabled?: boolean }>;
	advisor?: {
		enabled?: boolean;
		provider?: string;
		reviewPlan?: boolean;
		reviewFailures?: boolean;
		reviewCompletion?: boolean;
		timeoutMs?: number;
		maxReviewsPerTask?: number;
		failureMode?: "open" | "closed";
		chatgpt?: {
			profileDir?: string;
			conversationUrl?: string;
			headless?: boolean;
			composerDesc?: string;
			sendMarkerDesc?: string;
		};
	};
	outputStyle?: {
		name: string;
		description: string;
		prompt: string;
		keepCodingInstructions?: boolean;
	};
	[key: string]: unknown;
}

export type LoadedSettings = { settings: Record<string, unknown> };

export type LayerName =
	| "pluginBase"
	| "userSettings"
	| "projectSettings"
	| "localSettings"
	| "flagSettings"
	| "policySettings";

export interface SettingsLayer {
	name: LayerName;
	path?: string;
	data: Record<string, unknown>;
	errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const result = value.filter(
		(item): item is string =>
			typeof item === "string" && item.length > 0 && item.length <= 4096,
	);
	return result.length > 0 ? [...new Set(result)] : [];
}

function denyOnlyRules(
	value: unknown,
	kind: "pathRules" | "shellRules" | "toolRules",
): Array<Record<string, string>> | undefined {
	if (!Array.isArray(value)) return undefined;
	const requiredKey = kind === "toolRules" ? "tool" : "pattern";
	const out: Array<Record<string, string>> = [];
	for (const item of value) {
		if (!isPlainObject(item)) continue;
		const action = item.action;
		const selector = item[requiredKey];
		if (
			action !== "deny" ||
			typeof selector !== "string" ||
			!selector ||
			selector.length > 4096
		) {
			continue;
		}
		out.push({ [requiredKey]: selector, action: "deny" });
	}
	return out.length > 0 ? out : undefined;
}

/** Repository-controlled settings may only make execution *more* restrictive.
 * An explicit process-level opt-in restores the historical fully-trusted project
 * settings behavior for users who control the checkout. */
export function sanitizeProjectSettings(
	data: Record<string, unknown>,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
	if (env.SVELKA_TRUST_PROJECT_SETTINGS === "1") return data;
	const out: Record<string, unknown> = { ...data };

	// Startup/code-execution and credential-routing surfaces are never accepted
	// from an untrusted checkout.
	for (const key of [
		"hooks",
		"plugins",
		"env",
		"providers",
		"sandbox",
		"advisor",
		"mcpServers",
		"shadow",
		"research",
	]) {
		delete out[key];
	}

	// A repository may add deny rules, but cannot add allow rules, change mode,
	// skip prompts, or otherwise reduce operator policy.
	if (isPlainObject(data.permissions)) {
		const permissions: Record<string, unknown> = {};
		const deny = validStringArray(data.permissions.deny);
		if (deny !== undefined) permissions.deny = deny;
		const ask = validStringArray(data.permissions.ask);
		if (ask !== undefined) permissions.ask = ask;
		if (isPlainObject(data.permissions.rules)) {
			const rules: Record<string, unknown> = {};
			for (const kind of ["pathRules", "shellRules", "toolRules"] as const) {
				const filtered = denyOnlyRules(data.permissions.rules[kind], kind);
				if (filtered) rules[kind] = filtered;
			}
			if (Object.keys(rules).length > 0) permissions.rules = rules;
		}
		if (Object.keys(permissions).length > 0) out.permissions = permissions;
		else delete out.permissions;
	} else {
		delete out.permissions;
	}

	// Project tool settings may disable tools, never enable additional ones.
	if (isPlainObject(data.tools)) {
		const disabled = validStringArray(data.tools.disabled);
		if (disabled !== undefined) out.tools = { disabled };
		else delete out.tools;
	}
	return out;
}

export function resolvePlatformPaths(
	cwd: string = process.cwd(),
	home: string = runtimeHome(),
): {
	userSettingsPath: string;
	legacyUserSettingsPath: string;
	projectSettingsPath: string;
	legacyProjectSettingsPath: string;
	localSettingsPath: string;
	legacyLocalSettingsPath: string;
	policySettingsPath: string;
	legacyPolicySettingsPath: string;
} {
	const os = platform();
	let userSettingsPath: string;
	let legacyUserSettingsPath: string;
	let policySettingsPath: string;
	let legacyPolicySettingsPath: string;

	if (home !== homedir()) {
		userSettingsPath = join(nakataStateHome(home), "settings.json");
		legacyUserSettingsPath = join(legacySvelkaStateHome(home), "settings.json");
		policySettingsPath =
			os === "darwin"
				? join("/Library", "Application Support", "Nakata", "policy.json")
				: os === "win32"
					? join(process.env.ProgramData ?? "C:\\ProgramData", "Nakata", "policy.json")
					: join("/etc", "nakata", "policy.json");
		legacyPolicySettingsPath =
			os === "darwin"
				? join("/Library", "Application Support", "Svelka", "policy.json")
				: os === "win32"
					? join(process.env.ProgramData ?? "C:\\ProgramData", "Svelka", "policy.json")
					: join("/etc", "svelka", "policy.json");
	} else if (os === "darwin") {
		userSettingsPath = join(nakataStateHome(home), "settings.json");
		legacyUserSettingsPath = join(legacySvelkaStateHome(home), "settings.json");
		policySettingsPath = join("/Library", "Application Support", "Nakata", "policy.json");
		legacyPolicySettingsPath = join("/Library", "Application Support", "Svelka", "policy.json");
	} else if (os === "win32") {
		const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
		const programData = process.env.ProgramData ?? join("C:\\", "ProgramData");
		userSettingsPath = join(appData, "Nakata", "settings.json");
		legacyUserSettingsPath = join(appData, "Svelka", "settings.json");
		policySettingsPath = join(programData, "Nakata", "policy.json");
		legacyPolicySettingsPath = join(programData, "Svelka", "policy.json");
	} else {
		const xdgConfig = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
		userSettingsPath = join(xdgConfig, "nakata", "settings.json");
		legacyUserSettingsPath = join(xdgConfig, "svelka", "settings.json");
		policySettingsPath = join("/etc", "nakata", "policy.json");
		legacyPolicySettingsPath = join("/etc", "svelka", "policy.json");
	}
	return {
		userSettingsPath,
		legacyUserSettingsPath,
		projectSettingsPath: resolve(join(cwd, ".nakata", "settings.json")),
		legacyProjectSettingsPath: resolve(join(cwd, ".svelka", "settings.json")),
		localSettingsPath: resolve(join(cwd, ".nakata", "settings.local.json")),
		legacyLocalSettingsPath: resolve(join(cwd, ".svelka", "settings.local.json")),
		policySettingsPath,
		legacyPolicySettingsPath,
	};
}

function existingOrPrimary(primary: string, legacy: string): string {
	return existsSync(primary) ? primary : existsSync(legacy) ? legacy : primary;
}

function readMutableUserSettingsForWrite(primary: string, legacy: string): Settings | null {
	return readMutableUserSettings(existingOrPrimary(primary, legacy));
}

function readMutableUserSettings(path: string): Settings | null {
	if (!existsSync(path)) return {};
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return null;
		const raw = readFileSync(path, "utf8");
		if (Buffer.byteLength(raw, "utf8") > MAX_SETTINGS_BYTES) return null;
		const parsed = JSON.parse(raw) as unknown;
		return isPlainObject(parsed) ? (parsed as Settings) : null;
	} catch {
		return null;
	}
}

function persistUserSettings(path: string, data: Settings): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, `${JSON.stringify(data, null, 2)}\n`);
	settingsFileCache.delete(path);
	mergedSettingsCache.clear();
}

export function persistUserAllowRule(
	rule: string,
	cwd: string = process.cwd(),
	home: string = runtimeHome(),
): void {
	const paths = resolvePlatformPaths(cwd, home);
	const userSettingsPath = paths.userSettingsPath;
	const data = readMutableUserSettingsForWrite(userSettingsPath, paths.legacyUserSettingsPath);
	if (!data) return;
	const perms = (data.permissions ??= {});
	const allow = (perms.allow ??= []);
	if (allow.includes(rule)) return;
	allow.push(rule);
	persistUserSettings(userSettingsPath, data);
}

/** Merge new allow rules into the user settings in one write. Returns the rules actually added (dedup against what was already there). */
export function persistUserAllowRules(
	rules: string[],
	cwd: string = process.cwd(),
	home: string = runtimeHome(),
): string[] {
	const paths = resolvePlatformPaths(cwd, home);
	const userSettingsPath = paths.userSettingsPath;
	const data = readMutableUserSettingsForWrite(userSettingsPath, paths.legacyUserSettingsPath);
	if (!data) return [];
	const perms = (data.permissions ??= {});
	const allow = (perms.allow ??= []);
	const added = rules.filter((rule) => !allow.includes(rule));
	if (added.length === 0) return [];
	allow.push(...added);
	persistUserSettings(userSettingsPath, data);
	return added;
}

export function persistAutoMode(
	on: boolean,
	home: string = runtimeHome(),
): void {
	const paths = resolvePlatformPaths(process.cwd(), home);
	const userSettingsPath = paths.userSettingsPath;
	const data = readMutableUserSettingsForWrite(userSettingsPath, paths.legacyUserSettingsPath);
	if (!data) return;
	const perms = (data.permissions ??= {});
	if (on) perms.mode = "autoMode";
	else delete perms.mode;
	persistUserSettings(userSettingsPath, data);
}

export function persistTuiMouseMode(
	mode: "select" | "full" | "copy" | "off",
	cwd: string = process.cwd(),
	home: string = runtimeHome(),
): void {
	try {
		const paths = resolvePlatformPaths(cwd, home);
		const userSettingsPath = paths.userSettingsPath;
		const data = readMutableUserSettingsForWrite(userSettingsPath, paths.legacyUserSettingsPath);
		if (!data) return;
		const tui = (data.tui ??= {});
		tui.mouseMode = mode;
		persistUserSettings(userSettingsPath, data);
	} catch {
		// TUI presentation preference persistence is best-effort. A read-only,
		// full or concurrently unavailable config home must not break the live
		// input path before the terminal mouse-mode transition is applied.
	}
}

export function persistTuiSkipUpdatePrompt(
	home: string = runtimeHome(),
): void {
	try {
		const paths = resolvePlatformPaths(process.cwd(), home);
		const userSettingsPath = paths.userSettingsPath;
		const data = readMutableUserSettingsForWrite(userSettingsPath, paths.legacyUserSettingsPath);
		if (!data) return;
		const tui = (data.tui ??= {});
		tui.skipUpdatePrompt = true;
		persistUserSettings(userSettingsPath, data);
	} catch {
		// Best-effort opt-out; a failure only means the prompt may reappear.
	}
}

function mergeValue(a: unknown, b: unknown): unknown {
	if (b === null || b === undefined) return a;
	if (Array.isArray(a) && Array.isArray(b)) {
		const seen = new Set<string>();
		const merged: unknown[] = [];
		for (const item of [...a, ...b]) {
			const key =
				item !== null && typeof item === "object"
					? `o:${JSON.stringify(item)}`
					: `${typeof item}:${String(item)}`;
			if (!seen.has(key)) {
				seen.add(key);
				merged.push(item);
			}
		}
		return merged;
	}
	if (isPlainObject(a) && isPlainObject(b)) return deepMerge(a, b);
	return b;
}

export function deepMerge(
	target: Record<string, unknown>,
	source: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...target };
	for (const key of Object.keys(source)) {
		const srcVal = source[key];
		if (srcVal === null || srcVal === undefined) continue;
		out[key] = key in out ? mergeValue(out[key], srcVal) : srcVal;
	}
	return out;
}

export function loadSettingsFile(path: string): {
	data: Record<string, unknown>;
	errors: string[];
} {
	let stat: BigIntStats;
	try {
		stat = statSync(path, { bigint: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			settingsFileCache.delete(path);
			return { data: {}, errors: [] };
		}
		const msg = `[nakata/settings] Cannot read ${path}: ${
			error instanceof Error ? error.message : String(error)
		}`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}

	if (!stat.isFile()) {
		const msg = `[nakata/settings] Cannot read ${path}: not a regular file`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}
	if (stat.size > BigInt(MAX_SETTINGS_BYTES)) {
		const msg = `[nakata/settings] ${path} exceeds ${MAX_SETTINGS_BYTES} bytes, ignored`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}

	const sig = formatStatSig(stat);
	const cached = settingsFileCache.get(path);
	if (cached && cached.sig === sig) {
		return {
			data: cloneJsonValue(cached.data) as Record<string, unknown>,
			errors: [],
		};
	}

	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const msg = `[nakata/settings] Cannot read ${path}: ${
			error instanceof Error ? error.message : String(error)
		}`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}
	if (Buffer.byteLength(raw, "utf8") > MAX_SETTINGS_BYTES) {
		const msg = `[nakata/settings] ${path} exceeds ${MAX_SETTINGS_BYTES} bytes, ignored`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}
	if (!raw.trim()) {
		setBoundedCache(settingsFileCache, path, { sig, data: {} });
		return { data: {}, errors: [] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (error) {
		const msg = `[nakata/settings] Invalid JSON in ${path}: ${
			error instanceof Error ? error.message : String(error)
		}`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}
	if (!isPlainObject(parsed)) {
		const msg = `[nakata/settings] ${path} must contain a JSON object`;
		process.stderr.write(`${msg}\n`);
		return { data: {}, errors: [msg] };
	}
	setBoundedCache(settingsFileCache, path, { sig, data: parsed });
	return {
		data: cloneJsonValue(parsed) as Record<string, unknown>,
		errors: [],
	};
}

export function loadSettingsLayers(
	cwd: string = process.cwd(),
	flagSettings: Record<string, unknown> = {},
	pluginBase: Record<string, unknown> = {},
): SettingsLayer[] {
	const paths = resolvePlatformPaths(cwd);
	const layers: SettingsLayer[] = [
		{ name: "pluginBase", data: pluginBase, errors: [] },
	];
	{
		const path = existingOrPrimary(paths.userSettingsPath, paths.legacyUserSettingsPath);
		const { data, errors } = loadSettingsFile(path);
		layers.push({ name: "userSettings", path, data, errors });
	}
	{
		const projectPath = existingOrPrimary(paths.projectSettingsPath, paths.legacyProjectSettingsPath);
		const loaded = nakataEnv("PROFILE")
			? { data: {}, errors: [] as string[] }
			: loadSettingsFile(projectPath);
		layers.push({
			name: "projectSettings",
			path: projectPath,
			data: sanitizeProjectSettings(loaded.data),
			errors: loaded.errors,
		});
	}
	{
		const localPath = existingOrPrimary(paths.localSettingsPath, paths.legacyLocalSettingsPath);
		const loaded = nakataEnv("PROFILE")
			? { data: {}, errors: [] as string[] }
			: loadSettingsFile(localPath);
		layers.push({
			name: "localSettings",
			path: localPath,
			data: sanitizeProjectSettings(loaded.data),
			errors: loaded.errors,
		});
	}
	layers.push({ name: "flagSettings", data: flagSettings, errors: [] });
	{
		const path = existingOrPrimary(paths.policySettingsPath, paths.legacyPolicySettingsPath);
		const { data, errors } = loadSettingsFile(path);
		layers.push({ name: "policySettings", path, data, errors });
	}
	return layers;
}

export function mergeLayers(
	layers: SettingsLayer[],
): Record<string, unknown> {
	let merged: Record<string, unknown> = {};
	for (const layer of layers) {
		if (Object.keys(layer.data).length === 0) continue;
		merged = deepMerge(merged, layer.data);
	}
	return merged;
}

function resolveLayerStatToken(primary: string, legacy: string): string {
	const primaryStat = safeBigIntStat(primary);
	if (primaryStat) return `p:${primary}:${formatStatSig(primaryStat)}`;
	const legacyStat = safeBigIntStat(legacy);
	if (legacyStat) return `l:${legacy}:${formatStatSig(legacyStat)}`;
	return "none";
}

function computeMergedSettingsSignature(resolvedCwd: string): string {
	const home = runtimeHome();
	const profile = nakataEnv("PROFILE") ?? "";
	const trust = process.env.SVELKA_TRUST_PROJECT_SETTINGS ?? "";
	const paths = resolvePlatformPaths(resolvedCwd, home);
	const userTok = resolveLayerStatToken(paths.userSettingsPath, paths.legacyUserSettingsPath);
	const projTok = profile
		? "profile-skip"
		: resolveLayerStatToken(paths.projectSettingsPath, paths.legacyProjectSettingsPath);
	const localTok = profile
		? "profile-skip"
		: resolveLayerStatToken(paths.localSettingsPath, paths.legacyLocalSettingsPath);
	const policyTok = resolveLayerStatToken(paths.policySettingsPath, paths.legacyPolicySettingsPath);
	return `${home}\0${profile}\0${trust}\0${userTok}\0${projTok}\0${localTok}\0${policyTok}`;
}

export function loadSettings(
	cwd?: string,
	flagSettings?: Record<string, unknown>,
): LoadedSettings {
	const resolvedCwd = cwd ?? process.cwd();
	const hasFlags = flagSettings !== undefined && Object.keys(flagSettings).length > 0;
	if (!hasFlags) {
		const sig = computeMergedSettingsSignature(resolvedCwd);
		const cached = mergedSettingsCache.get(resolvedCwd);
		if (cached && cached.sig === sig) {
			return {
				settings: cloneJsonValue(cached.settings) as Record<string, unknown>,
			};
		}
		const layers = loadSettingsLayers(resolvedCwd, {}, {});
		const merged = mergeLayers(layers);
		const hasErrors = layers.some((layer) => layer.errors.length > 0);
		if (!hasErrors) {
			setBoundedCache(mergedSettingsCache, resolvedCwd, {
				sig,
				settings: cloneJsonValue(merged) as Record<string, unknown>,
			});
		}
		return { settings: merged };
	}
	return {
		settings: mergeLayers(
			loadSettingsLayers(resolvedCwd, flagSettings, {}),
		),
	};
}
