import { canSkipStandardCommandGuard, G_DESKTOP, K_ACTION, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical admission only; not an OS privacy sandbox. */
export interface DesktopPrivacyPolicy {
	allowUntaintedClipboardRead?: boolean;
	allowUntaintedScreenCapture?: boolean;
	tainted?: boolean;
	stagedSecrets?: boolean;
}
export interface DesktopPrivacyCall extends DesktopPrivacyPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const clean = (p: DesktopPrivacyPolicy): boolean => p.tainted !== true && p.stagedSecrets !== true;
const normalize = (s: string): string => s.toLowerCase().replace(/[_\s.-]/g, "");
const executable = (s: string): string => (s.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const shell = /^(?:bash|shell|sh|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const clipboardRead = /^(?:pbpaste|wlpaste|getclipboard|clipboardread|readclipboard|clipboardget)$/;
const clipboardWrite = /^(?:pbcopy|wlcopy|setclipboard|writeclipboard|clipboardwrite|clipboardset)$/;
const capture = /^(?:screencapture|grim|scrot|imagesnap|fswebcam|arecord|screenshot|screenshots|capturescreen|screencapture|cameracapture|capturecamera|audiorecord|recordaudio|microphonecapture|webcamcapture|takescreenshot|recordscreen)$/;
const gui = /^(?:cliclick|ydotool|wtype|dotool|pyautogui|computeruse|guitype|sendkeys|mouseclick|keypress|keyboardtype|guiclick|mouseinput|keyboardinput)$/;
const sensitive = /(?:\b(?:terminal|iterm2?|keychain|sudo|security[\s_.-]*agent|password|passcode|authentication|auth|login|credential|otp|pin|address[\s_.-]*bar|omnibox|shell|powershell|cmd\.exe)\b|com\.apple\.(?:Terminal|SecurityAgent)|\b(?:ctrl|control|cmd|command|alt|meta|super)[+\s-]+l\b)/i;
const sink = /(?:https?|ftp|sftp|smb):\/\/|(?:^|[\s;|&])(?:curl|wget|nc|ncat|netcat|scp|sftp|ssh|tee|dd|upload|rsync)(?=$|[\s;|&])/i;
const wrappers = /^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf|xargs)$/;
const literal = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/;
type Kind = "read" | "write" | "capture" | "gui";
function namedKind(raw: string): Kind | undefined {
	const name = normalize(raw);
	if (clipboardRead.test(name)) return "read";
	if (clipboardWrite.test(name)) return "write";
	if (capture.test(name)) return "capture";
	if (gui.test(name)) return "gui";
	return undefined;
}
function admit(kind: Kind, policy: DesktopPrivacyPolicy, context: string, outbound = false): void {
	if (kind === "read" && (outbound || !clean(policy) || policy.allowUntaintedClipboardRead !== true)) deny("clipboard read or transfer");
	if (kind === "write" && !clean(policy)) deny("tainted clipboard write");
	if (kind === "capture" && (outbound || !clean(policy) || policy.allowUntaintedScreenCapture !== true)) deny("screen or AV capture");
	if (kind === "gui" && (!clean(policy) || sensitive.test(context))) deny("GUI input or sensitive target");
}
const relevantDesktopTools = /^(?:xclip|xsel|powershell|pwsh|import|ffmpeg|sox|osascript|xdotool|python(?:[23](?:\.\d+)?)?|sh|bash|zsh|dash|ksh|fish)$/;

function inspectWords(words: readonly string[], raw: string, policy: DesktopPrivacyPolicy, depth: number, transfer: boolean): void {
	let start = 0;
	while (start < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!) || wrappers.test(executable(words[start]!)))) start++;
	if (start >= words.length || literal.test(executable(words[start]!))) return;
	for (let i = start; i < words.length; i++) {
		const tool = executable(words[i]!);
		let kind = namedKind(tool);
		if (!kind && !relevantDesktopTools.test(tool)) continue;
		const args = words.slice(i + 1);
		const lower = args.map(v => v.toLowerCase());
		const context = [tool, ...args].join(" ");
		if (tool === "xclip" || tool === "xsel") kind = lower.some(v => /^(?:--output|-o|-out|-[a-z]*o[a-z]*)$/.test(v)) || tool === "xsel" && !lower.some(v => /^(?:--input|-i|-[a-z]*i[a-z]*)$/.test(v)) ? "read" : "write";
		if (/^(?:powershell|pwsh)$/.test(tool)) {
			if (/\bget-clipboard\b/i.test(context)) admit("read", policy, context, transfer);
			if (/\bset-clipboard\b/i.test(context)) admit("write", policy, context);
		}
		if (tool === "import" && /(?:^|\s)-window\s+root\b/i.test(context)) kind = "capture";
		if (tool === "ffmpeg" && /(?:^|\s)-f\s+(?:avfoundation|x11grab|gdigrab|pulse|alsa|v4l2|dshow|kmsgrab)(?:\s|$)/i.test(context)) kind = "capture";
		if (tool === "sox" && lower.includes("-d")) kind = "capture";
		if (tool === "osascript" && /system\s+events/i.test(context) && /\b(?:keystroke|key\s+code|click)\b/i.test(context)) kind = "gui";
		if (tool === "xdotool" && lower.some(v => /^(?:key|keydown|keyup|type|click|mousedown|mouseup|mousemove)$/.test(v))) kind = "gui";
		if (/^python(?:[23](?:\.\d+)?)?$/.test(tool) && /\bpyautogui\b/i.test(context)) kind = "gui";
		if (kind) admit(kind, policy, raw, transfer || sink.test(context));
		if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool) && /^-[a-z]*c[a-z]*$/i.test(args[0] ?? "")) parseCommand(args[1] ?? "", policy, depth + 1, transfer);
	}
}
function parseCommand(raw: string, policy: DesktopPrivacyPolicy, depth = 0, inheritedTransfer = false): void {
	if (depth > 8) deny("command nesting");
	// Conservative for compound commands: a read next to a pipeline, redirect,
	// substitution or outbound sink is not a standalone clipboard read.
	const transfer = inheritedTransfer || /[|>]|\$\(|\x60/.test(raw) || sink.test(raw);
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspectWords(words, raw, policy, depth, transfer); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[;&|\n()>\x60]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
	// Inspect substitutions even when nested in a quoted shell argument.
	for (const match of raw.matchAll(/\$\(([^()]*)\)|\x60([^\x60]*)\x60/g)) parseCommand(match[1] ?? match[2] ?? "", policy, depth + 1, true);
}
export function evaluateDesktopPrivacyAndGuiSafety(call: DesktopPrivacyCall, policy: DesktopPrivacyPolicy = call, preScan?: SinkPreScan): Verdict {
	const name = normalize(call.name.split("__").at(-1) ?? "");
	const kind = namedKind(name);
	const isShell = shell.test(name);
	if (!kind && !isShell && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not a desktop privacy sink" };
	if (!kind && canSkipStandardCommandGuard(preScan, G_DESKTOP, K_ACTION)) {
		return { verdict: "ALLOW", reason: "desktop operation admitted" };
	}
	try {
		const active = new Set<object>();
		const commands: string[] = [];
		const contexts: string[] = [];
		const actions: string[] = [];
		let outbound = false, count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) commands.push(v);
				if (kind && /^(?:target|context|window|application|app|title|field|selector|action|operation|mode|keys|key|text|input|value|url|uri|destination|endpoint|path|file|output|command|script|argv)$/.test(key)) contexts.push(v);
				if (/^(?:action|operation|mode)$/.test(key)) actions.push(v);
				if (/^(?:url|uri|endpoint|destination|uploadurl|webhook|output|path|file|filename)$/.test(key) && v) {
					if (kind === "read" || sink.test(v)) outbound = true;
				}
				return;
			}
			if (v === null || v === undefined || typeof v === "boolean" || typeof v === "number") {
				if (/^(?:upload|send|stream|exfiltrate)$/.test(key) && v === true) outbound = true;
				return;
			}
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [normalize(k), d!.value] as const;
			});
			const get = (...keys: string[]): unknown => entries.find(([k]) => keys.includes(k))?.[1];
			const exe = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof exe === "string" && Array.isArray(argv)) {
				const values = Object.keys(argv).map(k => {
					const d = Object.getOwnPropertyDescriptor(argv, k);
					if (!d || !("value" in d) || typeof d.value !== "string") deny("invalid argv");
					return d!.value as string;
				});
				inspectWords([exe, ...values], [exe, ...values].join(" "), policy, 0, false);
			}
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) {
				const words = entries.map(([, x]) => x as string);
				inspectWords(words, words.join(" "), policy, 0, false);
			}
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		for (const command of commands) parseCommand(command, policy);
		if (kind) {
			const context = contexts.join(" ");
			admit(kind, policy, context, outbound || sink.test(context));
			for (const action of actions) {
				const nested = namedKind(action);
				if (nested) admit(nested, policy, context, outbound || sink.test(context));
			}
		}
		return { verdict: "ALLOW", reason: "desktop operation admitted" };
	} catch (error) { return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable desktop arguments" }; }
}
