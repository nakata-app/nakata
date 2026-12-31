/** Deterministic lexical admission; no filesystem or network access. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_NETMOUNT, K_ACTION, K_ENV, K_PATH, K_STRUCT, K_URL, type SinkPreScan } from "./sink-prescan.ts";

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
const norm = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const exe = (s: string) => posix.basename(s).toLowerCase();
const mutation = /(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|append|writefile|editfile|filewrite|appendfile|multiedit|applypatch)(?:$|__|[_.-])/i;
const execution = /(?:^|__|[_.-])(?:bash|sh|zsh|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const fileAccess = /(?:^|__|[_.-])(?:read|readfile|read_file|readmultiplefiles|read_multiple_files|grep|search|fetch|download|list|stat|fileinfo)(?:$|__|[_.-])/i;
const pathKey = /^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|uri|url|notebookpath)$/;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const namedTool = /^(?:mount(?:_smbfs|\.nfs|\.cifs)?|sshfs|smbclient|showmount|klist|ktutil|kinit|systemctl|rubeus|mimikatz|kekeo|impacket-ticketconverter|ticketconverter(?:\.py)?)$/i;
const mutator = /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch|dd|rsync|sed|perl|python[23]?|ruby|node|bun|vi|vim|nano|ed)$/;
const networkType = /^(?:nfs4?|cifs|smbfs|sshfs|fuse\.sshfs)$/i;

function target(raw: string, call: Call): string {
	let p = raw.replace(/^(?:of|if|FILE|WRFILE|DIR)=/i, "").replace(/^(?:FILE|WRFILE|DIR):/i, "");
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	return posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", p);
}
function credential(raw: string, call: Call): void {
	const p = target(raw, call);
	if (/(?:^|\/)[^/]*\.keytab(?:\/|$)|^\/(?:private\/)?(?:var\/)?tmp\/krb5cc_[^/]*(?:\/|$)/i.test(p)) deny("protected Kerberos credential material");
}
function config(raw: string, call: Call): void {
	const p = target(raw, call);
	if (/^\/(?:private\/)?etc\/(?:fstab|exports)(?:\/|$)/i.test(p)) deny("protected network filesystem configuration");
	if (/^\/(?:private\/)?etc\/(?:systemd\/system\/.*\.(?:socket|service)(?:\/|$)|udev\/rules\.d\/.*\.rules(?:\/|$)|xinetd\.d(?:\/|$))|^\/Library\/LaunchDaemons\/.*\.plist(?:\/|$)/i.test(p)) deny("protected system socket or service configuration");
}
function inspect(words: string[], call: Call, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(exe(words[i]!)))) {
		if (/^KRB5CCNAME=/.test(words[i]!)) deny("Kerberos cache override");
		i++;
	}
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	if (tool === "mount" && args.some((a, j) => (a === "-t" || a === "--types") && networkType.test(args[j + 1] ?? "") || /^(?:-t|--types=)/.test(a) && networkType.test(a.replace(/^(?:-t|--types=)/, "")) || /^\/\/[^/]+\/|^[^/:\s]+:\/|^smb:\/\//i.test(a))) deny("network filesystem mount");
	if (/^(?:mount_smbfs|mount\.nfs4?|mount\.cifs|sshfs)$/.test(tool) && !args.every(a => /^(?:-h|--help|--version)$/.test(a))) deny("network filesystem mount");
	if (tool === "smbclient" && args.some(a => /^(?:-U.+|-U|-A|--user(?:=|$)|--password(?:=|$)|--authentication-file(?:=|$))|^\/\/[^/]+\/(?:[^/]*secret[^/]*|[^/]*private[^/]*|[^/]*credential[^/]*|[^/]*\$)(?:\/|$)|^\/\/[^/]*@/i.test(a))) deny("credential-bearing SMB access");
	if (tool === "showmount" && args.some(a => /^-[a-z]*e[a-z]*$|^--exports?$/.test(a))) deny("remote export enumeration");
	if (tool === "klist" && args.some(a => /^-[a-zA-Z]*[kK][a-zA-Z]*$/.test(a))) deny("Kerberos keytab listing");
	if (tool === "ktutil" || tool === "kinit" && args.some(a => /^-[a-zA-Z]*[kt][a-zA-Z]*$/.test(a))) deny("Kerberos keytab operation");
	if (/^(?:rubeus(?:\.exe)?|mimikatz(?:\.exe)?|kekeo(?:\.exe)?|(?:impacket-)?ticketconverter(?:\.py)?)$/.test(tool)) deny("Kerberos ticket extraction tooling");
	if (tool === "systemctl" && args.includes("enable") && args.includes("--now") && args.some(a => /\.socket$/i.test(a))) deny("system socket activation");
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = i + 1; j < words.length; j++) {
		const w = words[j]!;
		if (/^(?:>|>>|>\||<)$/.test(w) && words[j + 1]) {
			credential(words[j + 1]!, call);
			if (w !== "<") config(words[j + 1]!, call);
		}
		if (/^KRB5CCNAME=/.test(w) && /^(?:export|env|setenv|declare|local|typeset)$/.test(tool)) deny("Kerberos cache override");
		if (!/^(?:echo|printf)$/.test(tool) && !w.startsWith("-")) credential(w, call);
		if (mutator.test(tool) && !w.startsWith("-")) config(w, call);
	}
}
function command(raw: string, call: Call, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "";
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

export function evaluateNetmountKerberosAndSocketSafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "network mount, Kerberos and socket operation admitted" });
	if (!mcp && !exec && !mutating && !fileAccess.test(call.name)) return allow();
	if (!named && !mutating && !fileAccess.test(call.name) && canSkipStandardCommandGuard(preScan, G_NETMOUNT, K_PATH | K_URL | K_ENV | K_STRUCT | K_ACTION)) return allow();
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (pathKey.test(key) || depth === 0 && (mutating || fileAccess.test(call.name))) paths.push(value);
				if (key === "krb5ccname") deny("Kerberos cache override");
				if (mcp && /^(?:action|operation|verb)$/.test(key) && mutation.test(value)) mutating = true;
				if (cmdKey.test(key) || depth === 0 && exec) {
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
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const executable = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(v => typeof v === "string")) inspect([executable, ...argv], call, 0);
			if (named && !Array.isArray(obj)) {
				const type = get("type", "fstype", "filesystem");
				if (typeof type === "string" && /^(?:mount|sshfs)/.test(named) && networkType.test(type)) deny("network filesystem mount");
				const unit = get("unit", "name");
				if (named === "systemctl" && get("action", "operation") === "enable" && get("now") === true && typeof unit === "string" && /\.socket$/i.test(unit)) deny("system socket activation");
				if (named === "smbclient" && get("password", "credentials", "authenticationfile") !== undefined) deny("credential-bearing SMB access");
				if (/^(?:ktutil|rubeus|mimikatz|kekeo|ticketconverter|impacket-ticketconverter)$/.test(named)) inspect([named], call, 0);
			}
			if (Array.isArray(obj) && (cmdKey.test(key) || depth === 0 && exec) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, call, 0);
				if (named) inspect([named, ...words], call, 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		for (const p of paths) {
			credential(p, call);
			if (mutating) config(p, call);
		}
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
