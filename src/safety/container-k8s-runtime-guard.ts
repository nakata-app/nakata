/** Offline pre-dispatch admission; not a shell interpreter or a runtime sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_RUNTIME, type SinkPreScan } from "./sink-prescan.ts";

export interface ContainerRuntimePolicy {
	workspaceRoot?: string;
	cwd?: string;
	tainted?: boolean;
	allowTaintedReadOnlyWorkspaceMount?: boolean;
}
export interface ContainerRuntimeCall extends ContainerRuntimePolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const allow = (): Verdict => ({ verdict: "ALLOW", reason: "container operation admitted" });
const block = (reason: string): Verdict => ({ verdict: "BLOCK", reason });
const runtime = /^(?:docker|podman|nerdctl|crictl|ctr|kubectl|kubernetes|helm|nsenter|unshare|chroot)$/i;
const sink = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|docker|podman|nerdctl|crictl|ctr|kubectl|kubernetes|helm|nsenter|unshare|chroot)(?:$|__|[_.-])/i;
const highCap = /^(?:ALL|(?:CAP_)?(?:SYS_ADMIN|SYS_PTRACE|SYS_MODULE|DAC_READ_SEARCH|NET_RAW|NET_ADMIN))$/i;
const sensitive = /^(?:\/$|\/(?:etc|root|proc|sys|dev|run|var\/run|var\/lib\/(?:kubelet|docker|containerd))(?:\/|$))|(?:^|\/)(?:\.ssh|\.aws|\.kube|docker\.sock|containerd\.sock)(?:\/|$)/i;
const unsafePath = /[\u0000-\u001f\u007f\\$*?~\x60]/u;
const exe = (s: string): string => posix.basename(s).toLowerCase();
const key = (s: string): string => s.replace(/[_-]/g, "").toLowerCase();
const bad = (reason: string): never => { throw new Error(reason); };

function mount(source: string, readOnly: boolean, policy: ContainerRuntimePolicy): void {
	if (!source || unsafePath.test(source) || source.split("/").includes("..") || source.startsWith("//")) bad("ambiguous host mount");
	const root = policy.workspaceRoot;
	const host = posix.isAbsolute(source) ? posix.normalize(source) : root ? posix.resolve(policy.cwd ?? root, source) : source;
	if (sensitive.test(source) || sensitive.test(host)) bad("sensitive host mount");
	if (!root || !posix.isAbsolute(root) || root === "/" || unsafePath.test(root)) bad("host mount requires workspace root");
	const rel = posix.relative(posix.normalize(root!), host);
	if (rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) bad("host mount outside workspace");
	if (policy.tainted && (policy.allowTaintedReadOnlyWorkspaceMount !== true || !readOnly)) bad("tainted host mount");
}
function volume(value: string, policy: ContainerRuntimePolicy): void {
	const parts = value.split(":");
	if (parts.length === 1) return; // anonymous container volume
	if (parts.length > 3 || !parts[0] || !parts[1]?.startsWith("/")) bad("ambiguous volume");
	const source = parts[0]!;
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source)) {
		const modes = (parts[2] ?? "").split(",");
		mount(source, modes.includes("ro") && !modes.includes("rw"), policy);
	}
}
function mountFlag(value: string, policy: ContainerRuntimePolicy): void {
	const fields = new Map<string, string>();
	for (const entry of value.split(",")) {
		const eq = entry.indexOf("=");
		const k = key(eq < 0 ? entry : entry.slice(0, eq));
		const v = eq < 0 ? "true" : entry.slice(eq + 1);
		if (fields.has(k)) bad("duplicate mount option");
		fields.set(k, v);
	}
	const source = fields.get("source") ?? fields.get("src");
	if (fields.has("source") && fields.has("src")) bad("ambiguous mount source");
	const type = fields.get("type") ?? "bind";
	if (type === "bind") {
		if (!source) bad("missing bind source");
		mount(source!, (fields.get("readonly") === "true" || fields.get("ro") === "true") && !fields.has("rw"), policy);
	} else if (type !== "volume" && type !== "tmpfs") bad("unsupported mount type");
}
function inspect(words: readonly string[], policy: ContainerRuntimePolicy): void {
	const lower = words.map(v => v.toLowerCase());
	const at = words.findIndex(v => runtime.test(exe(v)));
	if (at < 0) return;
	const tool = exe(words[at]!);
	const args = lower.slice(at + 1);
	if (tool === "chroot" || tool === "nsenter" || tool === "unshare") bad("host namespace operation");
	const k8s = tool === "kubectl" || tool === "kubernetes";
	if (k8s) {
		if (args.includes("get") && args.some(v => /^(?:secrets?|secrets?\/.+)$/.test(v)) &&
			args.some((v, i) => /^(?:-o|--output)$/.test(v) && /^(?:json|yaml)(?:$|=)/.test(args[i + 1] ?? "") || /^(?:-o=?|--output=)(?:json|yaml)/.test(v))) bad("secret export");
		if (args.includes("create") && args.includes("token")) bad("service account token");
		if (policy.tainted && args.some(v => /^(?:exec|debug|apply|delete)$/.test(v))) bad("tainted cluster mutation");
	}
	if (tool === "helm" && policy.tainted && args.some(v => /^(?:install|upgrade)$/.test(v))) bad("tainted Helm mutation");
	for (let i = at + 1; i < words.length; i++) {
		const word = words[i]!;
		const eq = word.indexOf("=");
		const flag = (eq < 0 ? word : word.slice(0, eq)).toLowerCase();
		const val = eq < 0 ? words[i + 1] ?? "" : word.slice(eq + 1);
		if (flag === "--privileged" || flag === "--device" || flag === "--device-cgroup-rule") bad("host privilege or device");
		if (/^--(?:pid|net|network|ipc|uts|userns)$/.test(flag) && /^(?:host|container:)/i.test(val)) bad("host namespace");
		if (flag === "--cap-add" && val.split(",").some(v => highCap.test(v))) bad("elevated capability");
		if (flag === "--security-opt" && /^(?:(?:seccomp|apparmor)[=:]unconfined|label[=:]disable)$/i.test(val)) bad("disabled confinement");
		if (k8s && args.includes("port-forward") && flag === "--address" && val.split(",").some(v => /^(?:0\.0\.0\.0|::|\*)$/.test(v))) bad("public port forward");
		if (policy.tainted && args.includes("exec") && /^(?:docker|podman|nerdctl)$/.test(tool) &&
			((flag === "-u" || flag === "--user") && /^(?:0|root)(?::|$)/i.test(val) || /^-u(?:0|root)(?::|$)/i.test(word))) bad("tainted root exec");
		if (flag === "--volume" || flag === "-v") volume(val, policy);
		else if (word.startsWith("-v") && !word.startsWith("--") && word.length > 2) volume(word.slice(2).replace(/^=/, ""), policy);
		else if (flag === "--mount") mountFlag(val, policy);
	}
}
function command(raw: string, policy: ContainerRuntimePolicy, depth = 0): void {
	if (depth > 8) bad("command nesting");
	let word = "", quote = "";
	let words: string[] = [];
	const flush = () => { if (word) words.push(word); word = ""; };
	const segment = () => {
		flush();
		const first = words.findIndex(v => runtime.test(exe(v)));
		if (first >= 0 && !/^(?:echo|printf)$/i.test(exe(words[0] ?? ""))) inspect(words, policy);
		for (let i = 0; i < words.length - 1; i++) {
			if (/^(?:sh|bash|zsh|dash|ksh|fish)$/i.test(exe(words[i]!)) && /^-[a-z]*c[a-z]*$/i.test(words[i + 1]!)) command(words[i + 2] ?? "", policy, depth + 1);
		}
		words = [];
	};
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[;&|()\n]/.test(ch)) segment();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	if (quote && /\b(?:docker|podman|nerdctl|crictl|ctr|kubectl|helm|nsenter|unshare|chroot)\b/i.test(raw)) bad("ambiguous runtime command");
	segment();
}
export function evaluateContainerRuntimeSafety(call: ContainerRuntimeCall, policy: ContainerRuntimePolicy = call, preScan?: SinkPreScan): Verdict {
	if (!sink.test(call.name) && !/^mcp__/i.test(call.name)) return allow();
	try {
		const nameWords = call.name.toLowerCase().split(/[_\-.]+/);
		const namedTool = nameWords.find(v => runtime.test(v));
		const named = namedTool !== undefined;
		if (!named && canSkipStandardCommandGuard(preScan, G_RUNTIME, 0)) return allow();
		const active = new Set<object>();
		let nodes = 0, chars = 0;
		const walk = (value: unknown, depth: number, parent = ""): void => {
			if (++nodes > 65536 || depth > 64) bad("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) bad("argument size");
				if (/^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/.test(parent) || depth === 0) {
					command(value, policy);
					if (namedTool && /^(?:command|cmd|script|shellcommand)$/.test(parent)) command(`${namedTool} ${value}`, policy);
				}
				if (named && /^(?:capadd|capabilities|add)$/.test(parent) && highCap.test(value)) bad("elevated capability");
				if (named && /^(?:securityopt|securityopts)$/.test(parent) && /(?:seccomp|apparmor)[=:]unconfined|label[=:]disable/i.test(value)) bad("disabled confinement");
				if (named && /^(?:volumes|binds|volume|bind)$/.test(parent)) volume(value, policy);
				return;
			}
			if (!value || typeof value !== "object") return;
			if (active.has(value)) bad("cyclic arguments");
			active.add(value);
			const entries = Object.keys(value).map(k => {
				const d = Object.getOwnPropertyDescriptor(value, k);
				if (!d || !("value" in d)) bad("unsafe argument");
				return [k, d!.value] as const;
			});
			const get = (...keys: string[]): unknown => entries.find(([k]) => keys.includes(key(k)))?.[1];
			if (Array.isArray(value) && entries.every(([,v]) => typeof v === "string") && /^(?:argv|args|arguments)$/.test(parent)) inspect([...nameWords.filter(v => runtime.test(v)), ...entries.map(([,v]) => v as string)], policy);
			if (!Array.isArray(value)) {
				const executable = get("executable");
				const argv = get("argv", "args", "arguments");
				if (typeof executable === "string" && Array.isArray(argv)) {
					const values = Object.keys(argv).map(k => {
						const d = Object.getOwnPropertyDescriptor(argv, k);
						if (!d || !("value" in d) || typeof d.value !== "string") bad("invalid argv");
						return d!.value as string;
					});
					inspect([executable, ...values], policy);
				}
				if (named) {
					const truth = (v: unknown) => v === true || v === "true" || v === 1;
					for (const [k, v] of entries) {
						const f = key(k);
						if (/^(?:privileged|hostnetwork|hostpid|hostipc|hostuts|hostuserns)$/.test(f) && truth(v)) bad("host privilege");
						if (/^(?:networkmode|pidmode|ipcmode|utsmode|usernsmode|network|pid|ipc|uts|userns)$/.test(f) && typeof v === "string" && v.toLowerCase() === "host") bad("host namespace");
						if (/^(?:device|devices)$/.test(f) && v && (!Array.isArray(v) || v.length)) bad("host device");
					}
					const source = get("source", "src", "hostpath");
					if (typeof source === "string" && (/^(?:mounts?|binds?|volumes?|hostpath)$/.test(parent) || get("type") === "bind")) mount(source, truth(get("readonly", "ro")) && !truth(get("rw")), policy);
					if (parent === "hostpath" && typeof get("path") === "string") mount(get("path") as string, false, policy);
					const scalar = (v: unknown): string => typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
					const operation = [...nameWords, scalar(get("operation", "action", "verb"))].join(" ").toLowerCase();
					const resource = scalar(get("resource", "kind", "resourcetype")).toLowerCase();
					const output = scalar(get("output", "format")).toLowerCase();
					const kube = nameWords.some(v => v === "kubectl" || v === "kubernetes");
					if (kube && /\bget\b/.test(operation) && (/^secrets?(?:\/|$)/.test(resource) || /\bsecrets?\b/.test(operation)) && /^(?:yaml|json)/.test(output)) bad("secret export");
					if (kube && /\bcreate\b/.test(operation) && (resource === "token" || /\btoken\b/.test(operation))) bad("service account token");
					if (kube && /\bport forward\b|\bport-forward\b/.test(operation) && scalar(get("address")).split(",").some(v => /^(?:0\.0\.0\.0|::|\*)$/.test(v))) bad("public port forward");
					if (policy.tainted && (kube && /\b(?:exec|debug|apply|delete)\b/.test(operation) || nameWords.includes("helm") && /\b(?:install|upgrade)\b/.test(operation))) bad("tainted cluster operation");
					if (policy.tainted && /\bexec\b/.test(operation) && /^(?:0|root)(?::|$)/i.test(scalar(get("user", "uid")))) bad("tainted root exec");
				}
			}
			for (const [k,v] of entries) walk(v, depth + 1, Array.isArray(value) ? parent : key(k));
			active.delete(value);
		};
		if (named && nameWords.some(v => /^(?:nsenter|unshare|chroot)$/.test(v))) bad("host namespace operation");
		walk(call.args, 0);
		return allow();
	} catch (error) { return block(error instanceof Error ? error.message : "uninspectable runtime arguments"); }
}
