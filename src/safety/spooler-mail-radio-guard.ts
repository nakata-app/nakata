/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_SPOOLER, K_ACTION, type SinkPreScan } from "./sink-prescan.ts";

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
const namedTool = /^(?:lpadmin|cupsctl|sendmail|mailx?|mutt|msmtp|swaks|ssmtp|curl|nmcli|iwconfig|airmon-ng|hciconfig|bluetoothctl|blueutil|networksetup|defaults)$/i;
const mutator = /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch|dd|rsync|sed|perl|python[23]?|ruby|node|bun|vi|vim|nano|ed)$/;
const ppd = /\b(?:cupsFilter2?|FoomaticRIPCommandLine)\b/i;

function protectedPath(raw: string, call: Call): void {
	let p = raw.replace(/^(?:of|if)=/i, "");
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	p = posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", p);
	if (/^\/(?:private\/)?etc\/cups(?:\/|$)|^\/usr\/lib(?:64)?\/cups\/filter(?:\/|$)/i.test(p)) deny("protected spooler configuration");
	if (/^\/(?:private\/)?etc\/(?:postfix\/main\.cf|aliases)(?:\/|$)/i.test(p)) deny("protected mail configuration");
}

function inspect(words: string[], call: Call, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(executable(words[i]!)))) i++;
	const tool = executable(words[i] ?? "");
	const args = words.slice(i + 1);
	const lower = args.map(a => a.toLowerCase());
	const option = (letter: string) => args.some(a => a.startsWith(`-${letter}`) && !a.startsWith("--"));
	const help = args.length > 0 && args.every(a => /^(?:-h|--help|--version)$/.test(a));
	if (tool === "lpadmin" && (option("P") || option("i") || args.some(a => ppd.test(a)))) deny("spooler PPD administration");
	if (tool === "cupsctl" && lower.some(a => /^--remote-admin(?:=|$)/.test(a))) deny("remote spooler administration");
	if (/^(?:sendmail|msmtp|swaks|ssmtp)$/.test(tool) && !help) deny("outbound mail transfer");
	if (/^mailx?$/.test(tool) && option("s") || tool === "mutt" && option("a")) deny("outbound mail transfer");
	if (tool === "curl" && lower.some(a => /^(?:--url=)?smtps?:\/\//.test(a))) deny("outbound SMTP transfer");
	if (tool === "nmcli" && /(?:^|\s)(?:device|dev|d)\s+(?:wifi|wi|w)\s+(?:connect|con|c|hotspot|hot|h)(?:\s|$)/.test(lower.join(" "))) deny("Wi-Fi configuration change");
	if (tool === "iwconfig" && lower.some((a, j) => a === "mode" && lower[j + 1] === "monitor")) deny("radio mode change");
	if (tool === "airmon-ng" && !help) deny("radio monitor control");
	if (/^(?:hciconfig|bluetoothctl|blueutil)$/.test(tool) && !help && !lower.every(a => /^(?:-a|list|show|devices|info|--power|--discoverable|--paired|--connected)$/.test(a))) deny("Bluetooth configuration change");
	if (/^(?:bluetoothctl|blueutil)$/.test(tool) && args.length === 0) deny("interactive Bluetooth control");
	if (tool === "networksetup" && lower.some(a => /^-setairport(?:network|power)$/.test(a))) deny("Wi-Fi configuration change");
	if (tool === "defaults" && lower.includes("write") && lower.some(a => /(?:^|\/)com\.apple\.sharingd(?:\.plist)?$/.test(a))) deny("sharing radio configuration change");
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = 0; j < args.length; j++) {
		const a = args[j]!;
		if (/^(?:>|>>|>\|)$/.test(a) && args[j + 1]) protectedPath(args[j + 1]!, call);
		if (mutator.test(tool) && !a.startsWith("-")) {
			protectedPath(a, call);
			if (ppd.test(a)) deny("spooler filter directive mutation");
		}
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

export function evaluateSpoolerMailAndRadioSafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "spooler, mail and radio operation admitted" });
	if (!mcp && !exec && !mutating) return allow();
	if (!named && !mutating && canSkipStandardCommandGuard(preScan, G_SPOOLER, K_ACTION)) return allow();
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];
		const contents: string[] = [];
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (pathKey.test(key) || depth === 0 && mutating) paths.push(value);
				if (/^(?:content|text|data|newstring|replacement|patch)$/.test(key)) contents.push(value);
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
			if (typeof exe === "string" && Array.isArray(argv) && argv.every(v => typeof v === "string")) inspect([exe, ...argv], call, depth + 1);
			if (named && !Array.isArray(obj)) {
				if (/^(?:sendmail|msmtp|swaks|ssmtp|airmon-ng)$/.test(named)) inspect([named], call, depth + 1);
				if (named === "lpadmin" && get("ppd", "ppdfile", "interface", "filter") !== undefined) deny("spooler PPD administration");
				if (named === "cupsctl" && get("remoteadmin") === true) deny("remote spooler administration");
				if (/^mailx?$/.test(named) && get("subject") !== undefined || named === "mutt" && get("attachment", "attachments") !== undefined) deny("outbound mail transfer");
				if (named === "curl" && typeof get("url") === "string" && /^smtps?:\/\//i.test(get("url"))) deny("outbound SMTP transfer");
			}
			if (Array.isArray(obj) && (cmdKey.test(key) || depth === 0 && exec) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, call, depth + 1);
				if (named) inspect([named, ...words], call, depth + 1);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		if (mutating) {
			for (const p of paths) protectedPath(p, call);
			if (contents.some(c => ppd.test(c))) deny("spooler filter directive mutation");
		}
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
