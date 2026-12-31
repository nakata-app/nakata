/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_FIRMWARE, K_ACTION, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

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
const pathKey = /^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|uri|url)$/;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const namedTool = /^(?:efibootmgr|nvram|flashrom|fwupdmgr|bless|grub-install|update-grub|bcdedit|security|secret-tool|kwallet-query|gpg2?|fdesetup|cryptsetup|dmsetup|diskutil)$/i;
const reading = /(?:^|__|[_.-])(?:read|readfile|read_file|readmultiplefiles|read_multiple_files|cat|download|open|view)(?:$|__|[_.-])/i;
const mutator = /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch|dd|rsync|sed|perl|python[23]?|ruby|node|bun|vi|vim|nano|ed)$/;

function protectedPath(raw: string, call: Call, write: boolean): void {
	let p = raw.replace(/^(?:of|if)=/i, "");
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	const resolved = posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", p);
	if (/(?:^|\/)login\.keychain-db(?:$|\/)|(?:^|\/)\.local\/share\/keyrings(?:$|\/)/i.test(resolved)) deny("protected keychain or keyring");
	if (write && /^\/(?:boot\/(?:grub[^/]*|efi)(?:\/|$)|sys\/firmware\/efi\/efivars(?:\/|$))/i.test(resolved)) deny("protected boot firmware path");
}

function inspect(words: string[], call: Call, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(executable(words[i]!)))) i++;
	const tool = executable(words[i] ?? "");
	const args = words.slice(i + 1);
	const lower = args.map(a => a.toLowerCase());
	const option = (letter: string) => args.some(a => /^-[^-]/.test(a) && a.slice(1).includes(letter));
	if (/^(?:efibootmgr|grub-install|update-grub)$/.test(tool)) deny("firmware or bootloader administration");
	if (tool === "nvram" && lower.some(a => /^boot-args=/.test(a))) deny("firmware boot argument mutation");
	if (tool === "flashrom" && (option("w") || lower.some(a => /^--write(?:=|$)/.test(a)))) deny("firmware write");
	if (tool === "fwupdmgr" && lower.includes("install")) deny("firmware installation");
	if (tool === "bless" && lower.some(a => /^--(?:mount|setboot)(?:=|$)/.test(a))) deny("boot volume mutation");
	if (tool === "bcdedit" && lower.includes("/set")) deny("boot configuration mutation");
	if (tool === "security" && (lower.includes("dump-keychain") || (lower.includes("find-generic-password") || lower.includes("find-internet-password")) && (option("w") || option("g")) || lower.includes("export") && option("k"))) deny("keychain secret extraction");
	if (tool === "secret-tool" && lower.some(a => /^(?:lookup|search)$/.test(a)) || tool === "kwallet-query" || /^gpg2?$/.test(tool) && lower.some(a => /^--export-secret-(?:keys|subkeys)(?:=|$)/.test(a))) deny("keyring secret extraction");
	if (tool === "fdesetup" && lower.some(a => /^(?:disable|remove)$/.test(a))) deny("disk encryption tamper");
	if (tool === "cryptsetup" && lower.some(a => /^(?:luksdump|luksaddkey|luksremovekey|lukserase)$/.test(a))) deny("disk encryption tamper");
	if (tool === "dmsetup" && lower.includes("table") && lower.includes("--showkeys")) deny("disk encryption key exposure");
	if (tool === "diskutil" && lower.includes("apfs") && lower.includes("decryptvolume")) deny("disk encryption tamper");
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = 0; j < args.length; j++) {
		const a = args[j]!;
		if (/^(?:>|>>|>\||<)$/.test(a) && args[j + 1]) protectedPath(args[j + 1]!, call, a !== "<");
		if (!a.startsWith("-") && !/^(?:echo|printf|git)$/.test(tool)) protectedPath(a, call, mutator.test(tool));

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

export function evaluateFirmwareBootAndKeychainSafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "firmware, boot and keychain operation admitted" });
	const read = reading.test(call.name);
	if (!mcp && !exec && !mutating && !read) return allow();
	if (!named && !mutating && !read && canSkipStandardCommandGuard(preScan, G_FIRMWARE, K_PATH | K_URL | K_ACTION)) return allow();
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (pathKey.test(key) || depth === 0 && (mutating || read)) paths.push(value);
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
				return [normalize(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const exe = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof exe === "string" && Array.isArray(argv) && argv.every(v => typeof v === "string")) inspect([exe, ...argv], call, 0);
			if (named && !Array.isArray(obj)) {
				const verb = get("action", "operation", "verb", "subcommand");
				const flags = get("flags", "options");
				const words = [named];
				if (typeof verb === "string") words.push(verb);
				if (Array.isArray(flags) && flags.every(v => typeof v === "string")) words.push(...flags);
				inspect(words, call, 0);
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
		if (mutating || read || mcp) for (const p of paths) protectedPath(p, call, mutating);
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}