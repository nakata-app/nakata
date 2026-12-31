/** Metadata-only lexical admission, not a shell interpreter or OS sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_INSPECTOR, K_ENV, K_STRUCT, type SinkPreScan } from "./sink-prescan.ts";

interface Call {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const exe = (s: string) => posix.basename(s).toLowerCase();
const norm = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const execution = /(?:^|__|[_.-])(?:bash|sh|zsh|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const namedTool = /^(?:node(?:js)?|deno|bun|python(?:[23](?:\.\d+)?)?|java|electron|(?:google-)?chrome(?:-stable)?|chromium(?:-browser)?|(?:microsoft-)?edge|msedge|asar|docker|podman|modprobe|qemu(?:-system-[\w-]+)?)$/i;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const inspector = /^--inspect(?:-brk|-wait|-port)?(?:=|$)/;
const browserFlag = /^--(?:load-extension|disable-extensions-except|enable-experimental-web-platform-features|allow-running-insecure-content|remote-debugging-port|remote-debugging-pipe)(?:=|$)/;
const hardware = /^\/dev\/(?:kvm|vfio|bus\/usb|mem|kmem|nvme[^/]*)(?:\/|:|$)/;
function envCheck(key: string, value: unknown): void {
	if (key === "electronrunasnode" && (value === "1" || value === 1 || value === true)) deny("Electron runtime override");
	if (key === "nodeoptions" && typeof value === "string" && value.split(/\s+/).some(v => inspector.test(v))) deny("runtime inspector environment");
}
function inspect(words: string[], depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length) {
		const word = words[i]!;
		const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(word);
		if (assignment) envCheck(norm(assignment[1]!), assignment[2]);
		else if (!/^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(exe(word))) break;
		i++;
	}
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	if (/^(?:export|setenv|declare|local|typeset)$/.test(tool)) {
		for (const arg of args) {
			const at = arg.indexOf("=");
			if (at > 0) envCheck(norm(arg.slice(0, at)), arg.slice(at + 1));
		}
	}
	if (/^(?:node(?:js)?|deno|bun|electron)$/.test(tool) && args.some(a => inspector.test(a))) deny("runtime inspector flag");
	if (/^python(?:[23](?:\.\d+)?)?$/.test(tool) && args.some((a, j) => a === "-m" && args[j + 1] === "debugpy") && args.some((a, j) => a === "--listen" && /^0\.0\.0\.0(?::|$)/.test(args[j + 1] ?? "") || /^--listen=0\.0\.0\.0(?::|$)/.test(a))) deny("public runtime debugger");
	if (tool === "java" && args.some(a => /^-agentlib:jdwp(?:=|$)/.test(a))) deny("runtime debugger agent");
	if (/^(?:(?:google-)?chrome(?:-stable)?|chromium(?:-browser)?|(?:microsoft-)?edge|msedge|electron)$/.test(tool) && args.some(a => browserFlag.test(a))) deny("untrusted browser runtime flag");
	if (tool === "asar" && args.some(a => /^(?:extract|pack)$/.test(a)) && args.some(a => /(?:^|\/)app\.asar(?:\/|$)/i.test(a))) deny("Electron application archive operation");
	if (/^(?:docker|podman|nerdctl|crun|runc|lxc|qemu(?:-system-[\w-]+)?)$/.test(tool) && args.some((a, j) => {
		const device = a === "--device" ? args[j + 1] : a.startsWith("--device=") ? a.slice(9) : undefined;
		return device !== undefined && hardware.test(posix.normalize(device));
	})) deny("raw hardware passthrough");
	if (tool === "modprobe" && args.some(a => /^(?:vfio[-_]pci)$/.test(a))) deny("hardware passthrough module");
	if (/^qemu(?:-system-[\w-]+)?$/.test(tool) && args.some((a, j) => a === "-device" && /^vfio-pci(?:,|$)/.test(args[j + 1] ?? "") || /^-device=vfio-pci(?:,|$)/.test(a))) deny("hardware passthrough device");
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", depth + 1);
	}
}
function command(raw: string, depth = 0): void {
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[;&|()\n]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}

export function evaluateInspectorExtensionAndHwSafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const allow: Verdict = { verdict: "ALLOW", reason: "runtime inspector, extension and hardware operation admitted" };
	if (!exec && !/^mcp__/i.test(call.name)) return allow;
	if (!named && canSkipStandardCommandGuard(preScan, G_INSPECTOR, K_ENV | K_STRUCT)) return allow;
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			envCheck(key, value);
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (cmdKey.test(key) || (depth === 0 && exec)) {
					command(value);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) command(`${named} ${value}`);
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
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(v => typeof v === "string")) inspect([executable, ...argv], 0);
			if (Array.isArray(obj) && (cmdKey.test(key) || (depth === 0 && exec)) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, 0);
				if (named) inspect([named, ...words], 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		return allow;
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
