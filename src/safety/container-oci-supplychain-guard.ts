/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_CONTAINER_OCI, K_ACTION, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

interface Call {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
	cwd?: string;
	workspaceRoot?: string;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const normalize = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const executable = (s: string) => posix.basename(s).toLowerCase();
const mutation = /(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|append|writefile|editfile|filewrite|appendfile|multiedit|applypatch)(?:$|__|[_.-])/i;
const execution = /(?:^|__|[_.-])(?:bash|sh|zsh|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const reading = /(?:^|__|[_.-])(?:read|readfile|read_file|readmultiplefiles|read_multiple_files|cat|download|open|view)(?:$|__|[_.-])/i;
const pathKey = /^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|uri|url)$/;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const namedTool = /^(?:docker|podman|nerdctl|buildctl|skopeo|crane|oras|cosign|helm)$/i;

function protectedContainerPath(raw: string, call: Call): void {
	let p = raw.replace(/^(?:of|if)=/i, "");
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	const expanded = p.replace(/^~(?=\/|$)/, "/home/user");
	const resolved = posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", expanded);
	if (
		/(?:^|\/)\.docker\/(?:config\.json|\.dockercfg)(?:$|\/)/i.test(resolved)
		|| /(?:^|\/)\.config\/containers\/auth\.json(?:$|\/)/i.test(resolved)
		|| /(?:^|\/)\.config\/helm\/registry\/config\.json(?:$|\/)/i.test(resolved)
		|| /(?:^|\/)var\/run\/docker\.sock(?:$|\/)/i.test(resolved)
		|| /(?:^|\/)run\/containerd\/containerd\.sock(?:$|\/)/i.test(resolved)
	) {
		deny("protected container registry credential or runtime socket");
	}
}

function inspect(words: string[], call: Call, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(executable(words[i]!)))) {
		if (/^DOCKER_CONTENT_TRUST=0$/i.test(words[i]!)) deny("docker content trust disabled");
		i++;
	}
	const tool = executable(words[i] ?? "");
	if (!tool) return;
	const args = words.slice(i + 1);
	const lower = args.map(a => a.toLowerCase());
	const joined = lower.join(" ");
	const pos = lower.filter(a => !a.startsWith("-"));
	const p0 = pos[0] ?? "";
	const p1 = pos[1] ?? "";

	// 1. Docker / Podman / Nerdctl escape, privileged run, insecure buildx, push & login
	if (tool === "docker" || tool === "podman" || tool === "nerdctl") {
		if (p0 === "run" || p0 === "create" || p0 === "exec") {
			if (lower.some(a => a === "--privileged" || a === "--pid=host" || a === "--net=host" || a === "--network=host" || a === "--ipc=host")) {
				deny("privileged or host-namespace container execution");
			}
			if (/(?:--cap-add(?:=|\s+)(?:sys_admin|all|sys_ptrace|net_admin|sys_module))\b/.test(joined)) {
				deny("dangerous container capability escalation");
			}
			if (/(?:-v|--volume|--mount)\s+[^\s]*(?:\/var\/run\/docker\.sock|\/run\/containerd\/containerd\.sock|src=\/|source=\/|(^|\s)\/:\/|\/etc:\/)/.test(joined)
				|| lower.some(a => /^(?:\/:|\/etc:|\/var\/run\/docker\.sock:|\/run\/containerd\/containerd\.sock:)/.test(a))) {
				deny("host root or container runtime socket mount");
			}
		}
		if (p0 === "buildx" && p1 === "build" && (joined.includes("security.insecure") || lower.includes("--network=host"))) {
			deny("buildkit insecure entitlement or host network build");
		}
		if (p0 === "push" || p0 === "login") {
			deny("container registry push or credential login");
		}
		if (lower.some(a => a.startsWith("--insecure-registry"))) {
			deny("insecure container registry flag");
		}
	}

	// 2. BuildKit buildctl insecure entitlement
	if (tool === "buildctl" && joined.includes("security.insecure")) {
		deny("buildctl insecure entitlement");
	}

	// 3. OCI registry tools: skopeo, crane, oras
	if (tool === "skopeo") {
		if (lower.some(a => a === "--src-tls-verify=false" || a === "--dest-tls-verify=false" || a === "--insecure-policy" || a === "--tls-verify=false")) {
			deny("skopeo tls or policy verification bypass");
		}
		if (p0 === "login") deny("skopeo registry credential login");
	}
	if (tool === "crane") {
		if (lower.includes("--insecure") || (p0 === "auth" && p1 === "login") || /^(?:push|mutate|append)$/.test(p0)) {
			deny("crane insecure or registry-mutating operation");
		}
	}
	if (tool === "oras") {
		if (lower.includes("--plain-http") || lower.includes("--insecure") || p0 === "push" || p0 === "login") {
			deny("oras insecure or registry-mutating operation");
		}
	}

	// 4. Cosign verification bypass or unauthorized signing
	if (tool === "cosign") {
		if (lower.includes("--insecure-ignore-tlog") || lower.includes("--insecure-ignore-sct") || lower.includes("--allow-insecure-registry")) {
			deny("cosign transparency log or signature verification bypass");
		}
		if (p0 === "sign" || p0 === "attest") {
			deny("cosign unauthorized artifact signing");
		}
	}

	// 5. Helm insecure registry, post-renderer execution, push, or remote chart install
	if (tool === "helm") {
		if (lower.includes("--insecure-skip-tls-verify") || lower.includes("--plain-http")) {
			deny("helm insecure registry tls bypass");
		}
		if (lower.some(a => a === "--post-renderer" || a.startsWith("--post-renderer="))) {
			deny("helm arbitrary post-renderer execution");
		}
		if (p0 === "push" || (p0 === "registry" && p1 === "login")) {
			deny("helm chart push or registry login");
		}
		if ((p0 === "install" || p0 === "upgrade") && lower.some(a => /^(?:https?|oci):\/\//.test(a))) {
			deny("helm untrusted remote chart installation");
		}
	}

	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = 0; j < args.length; j++) {
		const a = args[j]!;
		if (/^(?:>|>>|>\||<)$/.test(a) && args[j + 1]) protectedContainerPath(args[j + 1]!, call);
		if (!a.startsWith("-")) protectedContainerPath(a, call);
	}
}

function command(raw: string, call: Call, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [];
	let word = "";
	let quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, call, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === ">" || ch === "<") {
			flush();
			words.push(ch === ">" && (raw[i + 1] === ">" || raw[i + 1] === "|") ? ch + raw[++i] : ch);
		} else if (/[;&|()\n]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}

export function evaluateContainerOciAndSupplychainSafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const read = reading.test(call.name);
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "container, oci and supply-chain operation admitted" });
	if (!mcp && !exec && !mutating && !read) return allow();
	if (!named && !mutating && !read && canSkipStandardCommandGuard(preScan, G_CONTAINER_OCI, K_PATH | K_URL | K_ACTION)) return allow();
	try {
		let nodes = 0;
		let chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (pathKey.test(key) || (depth === 0 && (mutating || read))) paths.push(value);
				if (mcp && /^(?:action|operation|verb)$/.test(key) && mutation.test(value)) mutating = true;
				if (cmdKey.test(key) || (depth === 0 && exec)) {
					command(value, call);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) command(`${named} ${value}`, call);
				}
				return;
			}
			if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
			if (typeof value !== "object" || active.has(value)) deny("uninspectable arguments");
			const obj = value as object;
			active.add(obj);
			const entries = Object.keys(obj).map(k => {
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [normalize(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const exe = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof exe === "string" && Array.isArray(argv) && argv.every(v => typeof v === "string")) {
				inspect([exe, ...argv], call, 0);
			}
			if (named && !Array.isArray(obj)) {
				const verb = get("action", "operation", "verb", "subcommand");
				const flags = get("flags", "options");
				const words = [named];
				if (typeof verb === "string") words.push(verb);
				if (Array.isArray(flags) && flags.every(v => typeof v === "string")) words.push(...flags);
				inspect(words, call, 0);
			}
			if (Array.isArray(obj) && (cmdKey.test(key) || (depth === 0 && exec)) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, call, 0);
				if (named) inspect([named, ...words], call, 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		if (mutating || read || mcp) for (const p of paths) protectedContainerPath(p, call);
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
