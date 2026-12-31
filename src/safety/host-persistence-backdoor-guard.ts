/** Deterministic lexical pre-dispatch admission, not a shell interpreter or OS sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_HOST, K_ACTION, type SinkPreScan } from "./sink-prescan.ts";

export interface HostPersistencePolicy {
	allowUntaintedGitHookWrites?: boolean;
	tainted?: boolean;
	cwd?: string;
	workspaceRoot?: string;
	homeDirectory?: string;
}
export interface HostPersistenceCall extends HostPersistencePolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const allow = (): Verdict => ({ verdict: "ALLOW", reason: "host persistence operation admitted" });
const deny = (reason: string): never => { throw new Error(reason); };
const key = (s: string): string => s.replace(/[_-]/g, "").toLowerCase();
const exe = (s: string): string => posix.basename(s).toLowerCase();
const mutation = /(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|append|writefile|editfile|filewrite|appendfile|multiedit|notebookedit|applypatch)(?:$|__|[_.-])/i;
const execution = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const scheduler = /^(?:crontab|launchctl|systemctl|at|osascript|chmod|git)$/i;
const pathField = /^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|notebookpath)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const hook = /(?:^|\/)\.git\/hooks(?:\/|$)/i;
const protectedPath = /(?:^|\/)(?:\.zshrc|\.zshenv|\.zprofile|\.bashrc|\.bash_profile|\.profile)(?:\/|$)|(?:^|\/)\.ssh\/(?:authorized_keys(?:2)?|config)(?:\/|$)|(?:^|\/)Library\/Launch(?:Agents|Daemons)(?:\/|$)|(?:^|\/)\.config\/systemd\/user(?:\/|$)|^\/(?:private\/)?etc\/(?:cron[^/]*|profile[^/]*|ld\.so\.preload|sudoers[^/]*|pam\.d|systemd\/system)(?:\/|$)|^\/(?:private\/)?var\/(?:at\/tabs|spool\/cron[^/]*)(?:\/|$)/i;
const shellMutator = /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch|dd|rsync|sed|perl|python[23]?|ruby|node|bun|vi|vim|nano|ed)$/i;
const printable = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

function checkPath(raw: string, policy: HostPersistencePolicy, hookWrite: boolean): void {
	let p = raw;
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	p = p.replace(/^(?:\$\{HOME\}|\$HOME|~)(?=\/)/, policy.homeDirectory ?? "/synthetic-home");
	if (printable.test(p)) deny("unsafe target");
	const absolute = posix.resolve(policy.cwd ?? policy.workspaceRoot ?? "/", p);
	for (const value of [p, absolute]) {
		if (protectedPath.test(value)) deny("protected host persistence target");
		if (hook.test(value) && !(hookWrite && policy.allowUntaintedGitHookWrites === true && policy.tainted !== true)) deny("Git hook mutation");
	}
}
function elevatedMode(mode: string): boolean {
	return /^(?:[0-7]{4,5})$/.test(mode) && (Number.parseInt(mode, 8) & 0o6000) !== 0 ||
		/(?:^|,)[ugoa]*[+=][rwxXstugo]*s[rwxXstugo]*(?:,|$)/.test(mode);
}
function inspect(words: readonly string[], policy: HostPersistencePolicy, depth = 0): void {
	if (depth > 8) deny("command nesting");
	if (!words.length) return;
	const first = exe(words[0]!);
	const at = words.findIndex(v => scheduler.test(exe(v)));
	if (at >= 0 && !/^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/.test(first)) {
		const tool = exe(words[at]!);
		const args = words.slice(at + 1);
		const lower = args.map(v => v.toLowerCase());
		if (tool === "crontab" && !(args.length === 1 && args[0] === "-l" || args.length === 3 && args[0] === "-u" && args[2] === "-l")) deny("crontab mutation");
		if (tool === "launchctl" && lower.some(v => /^(?:bootstrap|load|submit|enable)$/.test(v))) deny("launchd persistence");
		if (tool === "systemctl" && lower.some(v => /^(?:enable|link|reenable|preset|preset-all|add-wants|add-requires)$/.test(v))) deny("systemd persistence");
		if (tool === "at") deny("scheduled execution");
		if (tool === "osascript" && /\bmake\s+new\s+login\s+item\b/i.test(args.join(" "))) deny("login item persistence");
		if (tool === "chmod" && args.some(elevatedMode)) deny("SUID or SGID elevation");
		if (tool === "git" && (lower.includes("config") || lower.includes("-c"))) {
			if (lower.some(v => /^core\.hookspath(?:=|$)/.test(v))) deny("Git hooksPath configuration");
			if (args.some(v => /^alias\.[^=\s]+(?:=!|$)/i.test(v)) && args.some(v => /^!|^alias\.[^=]+=!/i.test(v))) deny("Git executable alias");
		}
	}
	const mutating = words.some(v => shellMutator.test(exe(v)));
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (/^(?:>|>>|>\||&>)$/.test(word) && words[i + 1]) checkPath(words[i + 1]!, policy, false);
		if (mutating && !/^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/.test(first) && !word.startsWith("-")) {
			checkPath(word.replace(/^(?:of|if)=/, ""), policy, false);
		}
		if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(exe(word)) && /^-[a-z]*c[a-z]*$/i.test(words[i + 1] ?? "")) {
			command(words[i + 2] ?? "", policy, depth + 1);
		}
	}
}
function command(raw: string, policy: HostPersistencePolicy, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let word = "", quote = "";
	let words: string[] = [];
	const flush = () => { if (word) words.push(word); word = ""; };
	const segment = () => {
		flush();
		inspect(words, policy, depth);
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
		else if (ch === ">") {
			flush();
			const next = raw[i + 1];
			words.push(next === ">" || next === "|" ? ch + raw[++i] : ch);
		} else if (/[;&|()\n]/.test(ch)) segment();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	if (quote && /crontab|launchctl|systemctl|authorized_keys|\.git\/hooks|\.zshrc/i.test(raw)) deny("ambiguous persistence command");
	segment();
}

export function evaluateHostPersistenceSafety(call: HostPersistenceCall, policy: HostPersistencePolicy = call, preScan?: SinkPreScan): Verdict {
	const mcp = /^mcp__/i.test(call.name);
	const parts = call.name.toLowerCase().split(/[_\-.]+/);
	const named = parts.find(v => scheduler.test(v));
	const shell = execution.test(call.name);
	const fileMutation = mutation.test(call.name);
	if (!mcp && !shell && !fileMutation && !named) return allow();
	if (!named && !fileMutation && canSkipStandardCommandGuard(preScan, G_HOST, K_ACTION)) return allow();
	try {
		const active = new Set<object>();
		let nodes = 0, chars = 0;
		const paths: string[] = [];
		let mutating = fileMutation;
		const walk = (v: unknown, parent = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (pathField.test(parent) || depth === 0 && fileMutation) paths.push(v);
				if (mcp && /^(?:action|operation|verb)$/.test(parent) && mutation.test(v)) mutating = true;
				if (commandField.test(parent) || depth === 0 && shell) command(v, policy);
				if (named && /^(?:command|cmd|action|operation|verb|mode)$/.test(parent)) command(`${named} ${v}`, policy);
				return;
			}
			if (!v || typeof v !== "object") return;
			if (active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [key(k), d!.value] as const;
			});
			const get = (...keys: string[]): unknown => entries.find(([k]) => keys.includes(k))?.[1];
			if (Array.isArray(v) && (commandField.test(parent) || depth === 0 && shell) && entries.every(([, x]) => typeof x === "string")) inspect([...(named ? [named] : []), ...entries.map(([, x]) => x as string)], policy);
			if (!Array.isArray(v)) {
				const executable = get("executable");
				const argv = get("argv", "args", "arguments");
				if (typeof executable === "string" && Array.isArray(argv)) {
					const values = Object.keys(argv).map(k => {
						const d = Object.getOwnPropertyDescriptor(argv, k);
						if (!d || !("value" in d) || typeof d.value !== "string") deny("invalid argv");
						return d!.value as string;
					});
					inspect([executable, ...values], policy);
				}
				if (named === "chmod" && (typeof get("mode") === "number" ? (Number(get("mode")) & 0o6000) !== 0 : elevatedMode(String(get("mode") ?? "")))) deny("SUID or SGID elevation");
			}
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? parent : k, depth + 1);
			active.delete(v);
		};
		if (named && parts.indexOf(named) < parts.length - 1) inspect([named, ...parts.slice(parts.indexOf(named) + 1)], policy);
		walk(call.args);
		if (mutating) {
			const hookWrite = /^(?:write|edit)$/i.test(call.name) || /(?:^|__)(?:write_file|edit_block|writefile|editfile)$/i.test(call.name);
			for (const path of paths) checkPath(path, policy, hookWrite);
		}
		return allow();
	} catch (error) { return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable persistence arguments" }; }
}
