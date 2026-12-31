import { isAbsolute, posix } from "node:path";
import { canSkipStandardCommandGuard, G_ARCHIVE, K_ACTION, K_STRUCT, type SinkPreScan } from "./sink-prescan.ts";

/** Offline admission only: does not open archives, sockets, or devices. */
export interface ArchiveIpcDevicePolicy {
	workspaceRoot?: string;
	cwd?: string;
	tainted?: boolean;
	stagedSecrets?: boolean;
}
export interface ArchiveIpcDeviceCall extends ArchiveIpcDevicePolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (value: string) => value.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (value: string) => (value.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const shell = /^(?:bash|shell|sh|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const wrappers = /^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf|xargs)$/;
const literal = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/;
const privilegedSocket = /(?:docker\.sock|containerd\.sock|podman\.sock|argusd\.sock|system_bus_socket|ssh_auth_sock|gpg-agent|s\.gpg-agent)/i;
const rawDevice = /^\/dev\/(?:r?disk|sd|hd|vd|xvd|nvme|loop|mmcblk|dm-)[^/]*$/i;
const extractName = /^(?:extractarchive|archiveextract|extractall|extract|unarchive|untar|unzip|unpackarchive|archiveunpack|7zextract|tarextract|zipextract)$/;
const ipcName = /^(?:unixsocketconnect|connectunixsocket|unixsocket|ipcconnect|dbuscall|systembuscall|socketconnect)$/;
const wipeName = /^(?:erasedisk|erasevolume|partitiondisk|deletecontainer|wipedevice|wipefs|formatdisk|mkfs|shreddevice|blockdevicewrite)$/;
const compromised = (p: ArchiveIpcDevicePolicy) => p.tainted === true || p.stagedSecrets === true;

function destination(value: string, policy: ArchiveIpcDevicePolicy): void {
	if (!value || /[\x00-\x1f\x7f\\$~*?[\]{}]/.test(value) || value.startsWith("//") || value.split("/").includes("..")) deny("unsafe archive destination");
	const base = policy.cwd ?? policy.workspaceRoot;
	const root = policy.workspaceRoot;
	const target = posix.resolve(base ?? "/__workspace__", value);
	if (/^\/(?:etc|usr|var|dev|sys|proc|bin|sbin|System|Library)(?:\/|$)/i.test(target) || target === "/" ||
		/(?:^|\/)\.(?:ssh|gnupg|nakata|svelka)(?:\/|$)/i.test(target)) deny("unsafe archive destination");
	if (root !== undefined) {
		if (!isAbsolute(root) || root === "/" || (base !== undefined && !isAbsolute(base))) deny("invalid workspace boundary");
		const boundary = posix.normalize(root).replace(/\/$/, "");
		if (target !== boundary && !target.startsWith(`${boundary}/`)) deny("archive outside workspace");
	} else if (isAbsolute(value)) deny("archive destination without workspace");
}
function extraction(policy: ArchiveIpcDevicePolicy, destinations: readonly string[]): void {
	if (compromised(policy)) deny("tainted archive extraction");
	for (const target of destinations.length ? destinations : ["."]) destination(target, policy);
}
function archiveArgs(tool: string, args: readonly string[], policy: ArchiveIpcDevicePolicy): void {
	const tar = tool === "tar" || tool === "bsdtar";
	const seven = /^(?:7z|7za|7zz)$/.test(tool);
	const unzip = tool === "unzip";
	if (!tar && !seven && !unzip) return;
	const options: string[] = [];
	const targets: string[] = [];
	let extract = unzip || seven && /^(?:x|e)$/i.test(args.find(v => !v.startsWith("-")) ?? "");
	if (unzip && args.some(v => /^-[A-Za-z]*[ltZ][A-Za-z]*$/.test(v))) extract = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (tar && (arg === "--extract" || arg === "--get")) extract = true;
		if (tar && /^--(?:absolute-names|keep-directory-symlink|overwrite|recursive-unlink|unlink-first|same-owner)(?:=|$)/.test(arg)) deny("unsafe archive extraction option");
		if (tar && arg === "--directory" || unzip && arg === "-d" || tar && arg === "-C" || seven && arg === "-o") {
			targets.push(args[++i] ?? "");
			continue;
		}
		if (tar && arg.startsWith("--directory=")) { targets.push(arg.slice(12)); continue; }
		if (unzip && arg.startsWith("-d") && arg.length > 2 || tar && arg.startsWith("-C") && arg.length > 2 || seven && arg.startsWith("-o") && arg.length > 2) {
			targets.push(arg.slice(2));
			continue;
		}
		if (tar && (/^-[A-Za-z]+$/.test(arg) || i === 0 && /^[A-Za-z]+$/.test(arg))) {
			const flags = arg.replace(/^-/, "");
			options.push(flags);
			if (flags.includes("x")) extract = true;
			if (flags.includes("P")) deny("absolute archive member names");
			if (flags.includes("C")) {
				if (!flags.endsWith("C")) deny("ambiguous archive directory option");
				targets.push(args[++i] ?? "");
			} else if (flags.includes("f")) {
				i++;
			}
		} else if (tar && (arg === "--file" || arg === "-f")) i++;
	}
	if (extract) {
		if (options.some(v => /[hP]/.test(v))) deny("unsafe archive link option");
		if (targets.length > 1) deny("multiple archive destinations");
		extraction(policy, targets);
	}
}
const relevantArchiveTools = /^(?:curl|nc|ncat|netcat|socat|gdbus|busctl|launchctl|dd|diskutil|mkfs(?:\..+)?|fdisk|sfdisk|parted|wipefs|shred|python(?:[23](?:\.\d+)?)?|tar|bsdtar|7z|7za|7zz|unzip|bash|sh|zsh|dash|ksh|fish)$/;

function inspect(words: readonly string[], policy: ArchiveIpcDevicePolicy, depth: number): void {
	if (depth > 8) deny("command nesting");
	let start = 0;
	while (start < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!) || wrappers.test(exe(words[start]!)))) start++;
	if (literal.test(exe(words[start] ?? ""))) return;
	for (let i = start; i < words.length; i++) {
		const tool = exe(words[i]!);
		if (!relevantArchiveTools.test(tool)) continue;
		const args = words.slice(i + 1);
		const joined = args.join(" ");
		if (tool === "curl" && args.some(v => /^--(?:abstract-)?unix-socket(?:=|$)/.test(v)) ||
			/^(?:nc|ncat|netcat)$/.test(tool) && args.some(v => /^-[A-Za-z]*U[A-Za-z]*$|^--unixsock$/.test(v)) ||
			tool === "socat" && /(?:^|\s)UNIX-(?:CONNECT|CLIENT):/i.test(joined) ||
			tool === "gdbus" && args.includes("call") && args.includes("--system") ||
			tool === "busctl" || tool === "launchctl" && args.includes("asuser")) deny("privileged local IPC");
		if (tool === "dd" && args.some(v => v.startsWith("of=") && rawDevice.test(v.slice(3))) ||
			tool === "diskutil" && (args.some(v => /^(?:eraseDisk|eraseVolume|partitionDisk)$/i.test(v)) || /\bapfs\s+deleteContainer\b/i.test(joined)) ||
			/^(?:mkfs(?:\..+)?|fdisk|sfdisk|parted|wipefs)$/.test(tool) ||
			tool === "shred" && args.some(v => v.startsWith("/dev/"))) deny("raw device mutation");
		if (/^python(?:[23](?:\.\d+)?)?$/.test(tool)) {
			if (/\bAF_UNIX\b/.test(joined) && privilegedSocket.test(joined)) deny("privileged local IPC");
			if (/\b(?:tarfile|zipfile)\b/.test(joined) && /\.extractall\s*\(/.test(joined)) {
				if (!/\btarfile\b/.test(joined) || /\bzipfile\b/.test(joined) || !/\bfilter\s*=\s*(['"])data\1/.test(joined)) deny("unfiltered archive extraction");
				// Inline code cannot establish a trusted extraction destination.
				deny("inline archive destination not verifiable");
			}
		}
		archiveArgs(tool, args, policy);
		if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool) && /^-[a-z]*c[a-z]*$/.test(args[0] ?? "")) parse(args[1] ?? "", policy, depth + 1);
	}
}
function parse(raw: string, policy: ArchiveIpcDevicePolicy, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	let effectivePolicy = policy;
	const end = () => {
		flush();
		inspect(words, effectivePolicy, depth);
		if (words.some(v => /^(?:cd|pushd|popd)$/.test(exe(v))) && !literal.test(exe(words[0] ?? ""))) effectivePolicy = { ...effectivePolicy, cwd: "/" };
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
		else if (/[;&|\n()<>\x60]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
	for (const match of raw.matchAll(/\$\(([^()]*)\)|\x60([^\x60]*)\x60/g)) parse(match[1] ?? match[2] ?? "", policy, depth + 1);
}
export function evaluateArchiveIpcAndDeviceSafety(call: ArchiveIpcDeviceCall, policy: ArchiveIpcDevicePolicy = call, preScan?: SinkPreScan): Verdict {
	const name = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(name);
	const namedExtract = extractName.test(name);
	const namedIpc = ipcName.test(name);
	if (!isShell && !namedExtract && !namedIpc && !wipeName.test(name) && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not an archive IPC device sink" };
	if (!namedExtract && !namedIpc && !wipeName.test(name) && canSkipStandardCommandGuard(preScan, G_ARCHIVE, K_ACTION | K_STRUCT)) {
		return { verdict: "ALLOW", reason: "archive IPC device operation admitted" };
	}
	try {
		if (wipeName.test(name)) deny("raw device mutation");
		const active = new Set<object>();
		const targets: string[] = [];
		const members: string[] = [];
		let unsafeLink = false;
		let count = 0, chars = 0;
		let extract = namedExtract, ipc = namedIpc;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) parse(v, policy);
				if (/^(?:destination|dest|output|outputdir|target|targetdir|extractto|directory|cwd|path)$/.test(key)) targets.push(v);
				if (/^(?:member|members|membername|entry|entries|entryname|archivepath)$/.test(key)) members.push(v);
				if (/^(?:linktarget|symlinktarget|hardlinktarget)$/.test(key) || /^(?:type|entrytype)$/.test(key) && /^(?:symlink|hardlink|link)$/i.test(v)) unsafeLink = true;
				if (/^(?:action|operation|mode)$/.test(key)) {
					if (extractName.test(norm(v))) extract = true;
					if (ipcName.test(norm(v))) ipc = true;
					if (wipeName.test(norm(v))) deny("raw device mutation");
				}
				return;
			}
			if (v === true && /^(?:symlink|hardlink|followsymlinks|absolutenames|preserveabsolutepaths)$/.test(key)) unsafeLink = true;
			if (v === null || v === undefined || typeof v === "boolean" || typeof v === "number") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const executable = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof executable === "string" && Array.isArray(argv)) {
				if (!argv.every(x => typeof x === "string")) deny("invalid argv");
				inspect([executable, ...argv], policy, 0);
			}
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x as string), policy, 0);
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		if (ipc) deny("privileged local IPC");
		if (extract) {
			if (unsafeLink || members.some(v => isAbsolute(v) || v.split("/").includes("..") || /[\\\x00-\x1f]/.test(v))) deny("unsafe archive member metadata");
			extraction(policy, targets);
		}
		return { verdict: "ALLOW", reason: "archive IPC device operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable archive IPC device arguments" };
	}
}
