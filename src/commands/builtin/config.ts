import type { LocalCommand } from "../types.ts";
import { resolveProviderConfig } from "../../provider/index.ts";
import {
	existsSync,
	mkdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	loadSettingsFile,
	loadSettingsLayers,
	resolvePlatformPaths,
} from "../../config/settings.ts";

const BLOCKED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function keyParts(key: string): string[] | null {
	const parts = key.split(".").filter(Boolean);
	return parts.length > 0 && parts.every((part) => !BLOCKED_KEYS.has(part))
		? parts
		: null;
}

function getPath(root: Record<string, unknown>, parts: string[]): unknown {
	let value: unknown = root;
	for (const part of parts) {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		value = (value as Record<string, unknown>)[part];
	}
	return value;
}

function setPath(
	root: Record<string, unknown>,
	parts: string[],
	value: unknown,
): void {
	let target = root;
	for (const part of parts.slice(0, -1)) {
		const current = target[part];
		if (!current || typeof current !== "object" || Array.isArray(current)) {
			target[part] = {};
		}
		target = target[part] as Record<string, unknown>;
	}
	target[parts.at(-1)!] = value;
}

function unsetPath(root: Record<string, unknown>, parts: string[]): boolean {
	let target = root;
	for (const part of parts.slice(0, -1)) {
		const current = target[part];
		if (!current || typeof current !== "object" || Array.isArray(current)) return false;
		target = current as Record<string, unknown>;
	}
	return delete target[parts.at(-1)!];
}

function parseValue(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

function scopePath(
	cwd: string,
	scope: "project" | "local" | "user",
): string {
	const paths = resolvePlatformPaths(cwd);
	if (scope === "user") return paths.userSettingsPath;
	if (scope === "local") return paths.localSettingsPath;
	return paths.projectSettingsPath;
}

function parseScope(args: string[]): {
	scope: "project" | "local" | "user";
	args: string[];
} {
	const index = args.indexOf("--scope");
	if (index === -1) return { scope: "project", args };
	const value = args[index + 1];
	if (value !== "project" && value !== "local" && value !== "user") {
		throw new Error("--scope must be project, local, or user");
	}
	return {
		scope: value,
		args: args.filter((_, i) => i !== index && i !== index + 1),
	};
}

function readObject(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	const loaded = loadSettingsFile(path);
	if (loaded.errors.length > 0) throw new Error(loaded.errors.join("\n"));
	return loaded.data;
}

function writeObject(path: string, data: Record<string, unknown>): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	renameSync(temp, path);
}

export const configCommand: LocalCommand = {
	type: "local",
	name: "config",
	description: "Show the resolved configuration (model, provider, permissions).",
	async execute(input, ctx) {
		const [action = "show", ...rest] = input.args;
		if (action === "path") {
			const paths = resolvePlatformPaths(ctx.cwd);
			return {
				content: [
					`user:    ${paths.userSettingsPath}`,
					`project: ${paths.projectSettingsPath}`,
					`local:   ${paths.localSettingsPath}`,
					`policy:  ${paths.policySettingsPath}`,
				].join("\n"),
			};
		}
		if (action === "validate") {
			const layers = loadSettingsLayers(ctx.cwd);
			const files = layers.filter((layer) => layer.path);
			const errors = files.flatMap((layer) => layer.errors);
			return {
				content:
					errors.length === 0
						? `Configuration valid (${files.length} layers checked).`
						: errors.join("\n"),
				isError: errors.length > 0,
			};
		}
		if (action === "get") {
			const parts = keyParts(rest[0] ?? "");
			if (!parts) return { content: "Usage: /config get <dot.key>", isError: true };
			const value = getPath(ctx.settings, parts);
			return value === undefined
				? { content: `Config key not found: ${rest[0]}`, isError: true }
				: { content: JSON.stringify(value, null, 2) };
		}
		if (action === "set" || action === "unset") {
			const parsed = parseScope(rest);
			const parts = keyParts(parsed.args[0] ?? "");
			if (!parts) {
				return {
					content: `Usage: /config ${action} <dot.key>${action === "set" ? " <json-value>" : ""} [--scope project|local|user]`,
					isError: true,
				};
			}
			if (action === "set" && parsed.args.length < 2) {
				return { content: "Config set requires a value.", isError: true };
			}
			const path = scopePath(ctx.cwd, parsed.scope);
			const data = readObject(path);
			if (action === "set") {
				setPath(data, parts, parseValue(parsed.args.slice(1).join(" ")));
			} else if (!unsetPath(data, parts)) {
				return { content: `Config key not found in ${parsed.scope}: ${parsed.args[0]}`, isError: true };
			}
			writeObject(path, data);
			return {
				content: `${action === "set" ? "Set" : "Unset"} ${parsed.args[0]} in ${path}. Restart Nakata to apply it.`,
			};
		}
		if (action !== "show") {
			return {
				content: "Usage: /config [show|path|validate|get|set|unset]",
				isError: true,
			};
		}
		// Resolve provider config WITHOUT surfacing the apiKey/token (secret).
		const pc = resolveProviderConfig(ctx.model);
		const mode =
			(ctx.settings.permissions as { mode?: string } | undefined)?.mode ??
			"default";

		const lines = [
			"Nakata config",
			`  model:        ${pc.model}`,
			`  provider:     ${pc.type}`,
			`  base url:     ${pc.baseUrl ?? "(provider default)"}`,
			`  max tokens:   ${pc.maxTokens ?? "(default)"}`,
			`  temperature:  ${pc.temperature ?? "(provider default)"}`,
			`  permission:   ${mode}`,
			`  gateway:      ${process.env.SVELKA_GATEWAY_BASE_URL ?? "off"}`,
			`  cwd:          ${ctx.cwd}`,
			"",
			"Manage: /config get|set|unset <dot.key> [value] [--scope project|local|user]",
			"Inspect: /config path | /config validate",
		];
		return { content: lines.join("\n") };
	},
};
