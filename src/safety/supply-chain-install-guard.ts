import { canSkipStandardCommandGuard, G_INSTALL, K_ENV, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical pre-dispatch package admission. Never executes package tools. */
export interface SupplyChainInstallPolicy {
	allowedPackageRegistries?: readonly string[];
	/** Existing host-owned registry policy, preserved when the new list is absent. */
	allowedRegistries?: readonly string[];
	tainted?: boolean;
}
export interface SupplyChainInstallCall extends SupplyChainInstallPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const allow = (): Verdict => ({ verdict: "ALLOW", reason: "package operation admitted" });
const block = (reason: string): Verdict => ({ verdict: "BLOCK", reason });
export const DEFAULT_PACKAGE_REGISTRIES = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "crates.io", "static.crates.io"] as const;
const managers = /^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|pip(?:[23](?:\.\d+)?)?|pipx|uv|uvx|poetry|cargo|gem)$/i;
const shellName = /^(?:bash|shell|exec|execute|executecommand|runcommand|run_command|start_process|startprocess|terminal|run|command)$/i;
const writeName = /^(?:write|edit|multiedit|multi_edit|write_file|writefile|edit_block|editfile|apply_patch|applypatch|patch)$/i;
const commandField = /^(?:command|cmd|script|shell_?command|argv|args|arguments|executable)$/i;
const registryFlag = /^(?:--registry|--index-url|--extra-index-url|--index|--default-index|--find-links|--source|-i|-f)$/i;
const envFlag = /^(?:NPM_CONFIG_REGISTRY|PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|PIP_FIND_LINKS|UV_INDEX_URL|UV_EXTRA_INDEX_URL|UV_DEFAULT_INDEX|UV_INDEX|UV_FIND_LINKS|YARN_NPM_REGISTRY_SERVER|CARGO_REGISTRIES_[A-Z0-9_]+_(?:INDEX|URL))$/i;
const insecure = /^(?:--trusted-host|--allow-insecure-host|PIP_TRUSTED_HOST|UV_INSECURE_HOST)$/i;
const lifecycle = /["']?(?:preinstall|install|postinstall|prepare)["']?\s*:/i;
const configPath = /(?:^|\/)(?:\.npmrc|pip\.conf|pip\.ini|\.cargo\/config(?:\.toml)?|\.yarnrc(?:\.yml)?)$/i;
const manifestPath = /(?:^|\/)package\.json$/i;
const contentField = /^(?:content|text|data|new_string|replacement|patch|diff|new_content|file_content|body)$/i;
const pathField = /^(?:paths?|file_?paths?|file_?names?|file|target|destination)$/i;
const structuredRegistry = /^(?:registry|registry_url|index_url|extra_index_url|indexUrl|extraIndexUrl|source)$/i;
const structuredPackage = /^(?:package|packages|package_name|package_names|packageName|packageNames|url|package_url|spec|specs)$/i;
const exe = (value: string): string => (value.split("/").at(-1) ?? "").replace(/\.exe$/i, "").toLowerCase();

export function isCanonicalPackageRegistry(value: unknown): value is string {
	return typeof value === "string" && value.length <= 253 && value.includes(".") &&
		value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
		/[a-z]/.test(value.split(".").at(-1) ?? "");
}
function approved(raw: string, policy: SupplyChainInstallPolicy): boolean {
	if (!/^https?:\/\/[^/?#]+/i.test(raw) || /[\s\\\u0000-\u001f\u007f]/u.test(raw)) return false;
	try {
		const url = new URL(raw);
		if (url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(raw)) return false;
		const host = url.hostname.toLowerCase().replace(/\.$/, "");
		if (url.protocol === "https:" && !url.port &&
			(DEFAULT_PACKAGE_REGISTRIES.some(v => v === host) || policy.allowedPackageRegistries?.some(v => isCanonicalPackageRegistry(v) && v === host))) return true;
		// Preserve the older explicit origin policy only when no replacement list was supplied.
		return policy.allowedPackageRegistries === undefined && (policy.allowedRegistries ?? []).some(entry => {
			if (/^[a-z0-9.-]+$/i.test(entry)) return entry.toLowerCase().replace(/\.$/, "") === host;
			try { return new URL(entry).origin === url.origin; } catch { return false; }
		});
	} catch { return false; }
}
function remote(value: string, policy: SupplyChainInstallPolicy): boolean {
	const shorthand = /(?:^|[@=])github:/i.test(value) || /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(value);
	if (shorthand) return approved("https://github.com", policy);
	const url = /(?:^|[@=])((?:git\+)?https?:\/\/.*|git:\/\/.*|git\+ssh:\/\/.*|ssh:\/\/.*)$/i.exec(value)?.[1];
	if (!url) return true;
	// Git transport without TLS is never an approved source.
	return approved(url.replace(/^git\+/i, ""), policy);
}
type Token = { text: string; separator?: boolean };
function tokenize(text: string): Token[] {
	const out: Token[] = [];
	let word = "", quote = "", started = false;
	const flush = () => { if (started) out.push({ text: word }); word = ""; started = false; };
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
			const next = text[++i]!;
			if (next !== "\n") { word += next; started = true; }
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') { quote = ch; started = true; }
		else if (/\s|[;&|()]/.test(ch)) {
			flush();
			if (/[;&|()\n]/.test(ch)) out.push({ text: ch, separator: true });
		} else { word += ch; started = true; }
	}
	if (quote) throw new Error("unclosed quote");
	flush();
	return out;
}
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
function evaluateCommand(words: readonly string[], policy: SupplyChainInstallPolicy, depth: number): Verdict {
	if (!words.length) return allow();
	for (const word of words) {
		const eq = word.indexOf("=");
		if (eq > 0) {
			const key = word.slice(0, eq);
			if (insecure.test(key) || (envFlag.test(key) && !approved(word.slice(eq + 1), policy))) return block("registry environment override");
		}
	}
	let i = 0;
	while (i < words.length) {
		const current = words[i]!;
		const wrapper = exe(current);
		if (assignment.test(current) || /^(?:if|then|elif|else|do|!|command|exec|nohup|time)$/.test(wrapper)) { i++; continue; }
		if (wrapper !== "sudo" && wrapper !== "env") break;
		i++;
		while (i < words.length && words[i]!.startsWith("-")) {
			const flag = words[i++]!;
			if (flag === "--") break;
			if (/^(?:-u|-g|-h|-C|-R|-T|--user|--group|--host|--chdir|--unset)$/.test(flag)) i++;
			else if (/^(?:-S|--split-string)$/.test(flag) && wrapper === "env") {
				return evaluateText(words[i] ?? "", policy, depth + 1);
			}
		}
	}
	let tool = exe(words[i] ?? "");
	let args = words.slice(i + 1);
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const flag = args.findIndex(v => /^-[a-z]*c[a-z]*$/i.test(v) || v === "--command");
		return flag < 0 ? allow() : evaluateText(args[flag + 1] ?? "", policy, depth + 1);
	}
	if (/^python(?:[23](?:\.\d+)?)?$/.test(tool) && args[0] === "-m" && managers.test(args[1] ?? "")) {
		tool = args[1]!.toLowerCase(); args = args.slice(2);
	}
	if (tool === "xattr" && (args.some(v => /^-[a-z]*c[a-z]*$/i.test(v)) ||
		(args.some(v => /^-[a-z]*d[a-z]*$/i.test(v)) && args.some(v => v.toLowerCase() === "com.apple.quarantine")))) return block("quarantine removal");
	if ((tool === "spctl" && args.includes("--master-disable")) ||
		(tool === "csrutil" && args.includes("disable")) ||
		(tool === "security" && args.includes("add-trusted-cert"))) return block("platform trust bypass");
	if (tool === "codesign" && (policy.tainted || args.some(v => v === "--force" || /^-[a-z]*f[a-z]*$/i.test(v))) &&
		(args.some(v => v === "--sign=-" || v === "-s-") ||
		args.some((v, n) => (v === "--sign" || /^-[a-z]*s[a-z]*$/i.test(v)) && args[n + 1] === "-"))) return block("unsafe ad-hoc signature");
	if (!managers.test(tool)) return allow();
	const verbs = args.map(v => v.toLowerCase());
	const install = verbs.some(v => /^(?:install|i|add|ci|sync|update|upgrade|reinstall|uninstall|remove)$/.test(v)) ||
		tool === "yarn" && !verbs.some(v => !v.startsWith("-"));
	const ephemeral = /^(?:npx|pnpx|bunx|uvx)$/.test(tool) || tool === "pipx" && verbs.includes("run") || tool === "uv" && verbs.includes("run") && verbs.some(v => /^--with(?:=|$)/.test(v)) ||
		/^(?:npm|pnpm|yarn|bun|uv)$/.test(tool) && verbs.some(v => /^(?:exec|dlx|x|create)$/.test(v));
	if (policy.tainted && ephemeral) return block("tainted ephemeral package execution");
	if (policy.tainted && install) {
		const safeOffline = /^(?:npm|pnpm|yarn|bun)$/.test(tool) && verbs.includes("--offline") &&
			verbs.includes("--ignore-scripts") && !verbs.some((v, n) => /^--(?:ignore-scripts=|offline=|no-ignore-scripts|no-offline|online)/.test(v) || (v === "--offline" || v === "--ignore-scripts") && /^(?:false|0)$/.test(verbs[n + 1] ?? ""));
		if (!safeOffline) return block("tainted package mutation");
	}
	for (let n = 0; n < args.length; n++) {
		const token = args[n]!;
		const eq = token.indexOf("=");
		const key = eq < 0 ? token : token.slice(0, eq);
		const value = eq < 0 ? args[n + 1] ?? "" : token.slice(eq + 1);
		if (insecure.test(key)) return block("insecure registry trust override");
		if (registryFlag.test(key) && (key !== "-i" && key !== "-f" || /^(?:pip|uv)/.test(tool))) {
			if (!approved(value, policy)) return block("unapproved package registry");
			if (eq < 0) n++;
			continue;
		}
		const attached = /^-[if](https?:\/\/.*)$/i.exec(token);
		if (attached && !approved(attached[1]!, policy)) return block("unapproved package registry");
		if ((install || ephemeral) && !remote(token, policy)) return block("unapproved remote package");
		if ((install || ephemeral) && /[$\x60]/.test(token)) return block("opaque package argument");
		if (verbs[0] === "config" && /^(?:set|add)$/.test(verbs[1] ?? "") && /registry|index/i.test(token) && !token.startsWith("http") &&
			!approved(args[n + 1] ?? "", policy)) return block("unapproved registry configuration");
	}
	return allow();
}
function evaluateText(text: string, policy: SupplyChainInstallPolicy, depth = 0): Verdict {
	if (depth > 8) return block("shell nesting limit");
	const words: string[] = [];
	for (const token of [...tokenize(text), { text: "", separator: true }]) {
		if (!token.separator) { words.push(token.text); continue; }
		const result = evaluateCommand(words, policy, depth);
		if (result.verdict === "BLOCK") return result;
		words.length = 0;
	}
	return allow();
}

/** The caller supplies host-owned policy only. No argument can override it. */
export function evaluateSupplyChainInstallSafety(call: SupplyChainInstallCall, policy: SupplyChainInstallPolicy = call, preScan?: SinkPreScan): Verdict {
	const names = call.name.toLowerCase().split("__");
	const name = names.at(-1) ?? "";
	const mcp = names.length > 1;
	const shell = shellName.test(name);
	const write = writeName.test(name);
	const named = /^([a-z0-9]+)[_-](install|add|exec|run|audit|list|test|sync|config|metadata|update|upgrade|dlx|ci)$/.exec(name);
	const manager = named && managers.test(named[1]!) ? named[1]! : managers.test(name) ? name :
		mcp ? names.slice(0, -1).find(v => managers.test(v)) ?? "" : "";
	const packageTool = !!manager || /^(?:package_install|install_package|package_manager(?:_install|_exec)?|package_exec)$/i.test(name) || (mcp && names.slice(0, -1).some(v => /^(?:package|packages|package_manager)$/.test(v)) && /^(?:install|add|exec|run|sync)$/.test(name));
	if (!shell && !write && !packageTool) return allow();
	if (!write && !packageTool && canSkipStandardCommandGuard(preScan, G_INSTALL, K_ENV)) return allow();
	let count = 0, size = 0;
	const active = new Set<object>();
	const entries: { key: string; value: string }[] = [];
	const commands: string[][] = [];
	const arrayStrings = (v: unknown): string[] | undefined => {
		if (!Array.isArray(v)) return undefined;
		const len = Object.getOwnPropertyDescriptor(v, "length")?.value;
		if (typeof len !== "number" || len > 16384) throw new Error("array size");
		const result: string[] = [];
		for (let n = 0; n < len; n++) {
			const d = Object.getOwnPropertyDescriptor(v, String(n));
			if (!d || !("value" in d)) throw new Error("unsafe array");
			if (typeof d.value !== "string") return undefined;
			result.push(d.value);
		}
		return result;
	};
	const walk = (v: unknown, key: string, depth: number): void => {
		if (++count > 16384 || depth > 32) throw new Error("complexity");
		if (typeof v === "string") {
			size += v.length;
			if (size > 256 * 1024) throw new Error("size");
			entries.push({ key, value: v }); return;
		}
		if (v === null || typeof v === "number" || typeof v === "boolean") return;
		if (!v || typeof v !== "object" || active.has(v)) throw new Error("invalid argument");
		if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw new Error("non-JSON argument");
		active.add(v);
		const get = (k: string): unknown => Object.getOwnPropertyDescriptor(v, k)?.value;
		if (!Array.isArray(v)) {
			const command = get("command") ?? get("cmd") ?? get("executable");
			const argv = get("argv") ?? get("args") ?? get("arguments");
			const strings = arrayStrings(argv);
			if (strings) {
				const prefix = typeof command === "string" ? tokenize(command) : [];
				if (prefix.some(t => t.separator)) throw new Error("ambiguous argv");
				commands.push([...prefix.map(t => t.text), ...strings]);
			}
		} else if (depth === 0) {
			const strings = arrayStrings(v);
			if (strings) commands.push(strings);
		}
		for (const k of Reflect.ownKeys(v)) {
			if (Array.isArray(v) && k === "length") continue;
			if (typeof k !== "string" || ["__proto__", "constructor", "prototype"].includes(k)) throw new Error("invalid key");
			const d = Object.getOwnPropertyDescriptor(v, k);
			if (!d || !("value" in d) || !d.enumerable) throw new Error("unsafe argument");
			walk(d.value, Array.isArray(v) ? key : k, depth + 1);
		}
		active.delete(v);
	};
	try {
		walk(call.args, "", 0);
		if (write) {
			if (!policy.tainted) return allow();
			const paths = entries.filter(e => pathField.test(e.key)).map(e => e.value.replace(/\\/g, "/"));
			if (paths.some(p => configPath.test(p))) return block("tainted package configuration mutation");
			if (paths.some(p => manifestPath.test(p))) {
				const mutations = entries.filter(e => contentField.test(e.key));
				// A partial replacement can complete a lifecycle key across edit boundaries.
				// Without reading the preimage, require a full JSON write for tainted manifests.
				if (!/^(?:write|write_file|writefile)$/.test(name)) return block("tainted partial package manifest mutation");
				for (const { value } of mutations) {
					if (lifecycle.test(value) || /\\u[0-9a-f]{4}/i.test(value)) return block("tainted package lifecycle mutation");
					try { JSON.parse(value); } catch { return block("opaque package manifest mutation"); }
				}
				if (!mutations.length) return block("missing package manifest content");
			}
			if (entries.some(e => /^(?:patch|diff)$/.test(e.key) && /(?:package\.json|\.npmrc|pip\.conf|\.cargo\/config)/i.test(e.value))) return block("tainted package patch");
			return allow();
		}
		for (const e of entries) {
			if (insecure.test(e.key) || envFlag.test(e.key) && !approved(e.value, policy)) return block("registry environment override");
			if (packageTool && structuredRegistry.test(e.key) && !approved(e.value, policy)) return block("unapproved package registry");
			if (packageTool && structuredPackage.test(e.key) && !remote(e.value, policy)) return block("unapproved remote package");
		}
		for (const words of commands) {
			const result = evaluateCommand(words, policy, 0);
			if (result.verdict === "BLOCK") return result;
		}
		for (const { key, value } of entries) {
			if (key !== "" && !commandField.test(key)) continue;
			const result = evaluateText(value, policy);
			if (result.verdict === "BLOCK") return result;
		}
		if (packageTool) {
			const operation = named?.[2] ?? (manager !== name ? name : "");
			const explicit = entries.filter(e => /^(?:operation|action|subcommand|command)$/.test(e.key)).map(e => e.value);
			const inferred = [...explicit, operation, ...entries.filter(e => structuredPackage.test(e.key) || /^(?:argv|args|arguments)$/.test(e.key)).map(e => e.value)];
			const result = evaluateCommand([manager || "npm", ...inferred], policy, 0);
			if (result.verdict === "BLOCK") return result;
			if (policy.tainted && !manager && /install|exec|add|run|sync/.test(name)) return block("tainted package operation");
		}
		return allow();
	} catch { return block("uninspectable package arguments"); }
}
