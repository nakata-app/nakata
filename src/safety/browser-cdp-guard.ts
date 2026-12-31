import { evaluateToolPathSafety, type TaintPolicy as PathPolicy } from "./path-egress-guard.ts";
import { canSkipStandardCommandGuard, G_BROWSER, type SinkPreScan } from "./sink-prescan.ts";
import { evaluateOutboundUrlSafety } from "./ssrf-guard.ts";

export interface BrowserSafetyPolicy extends PathPolicy {
	allowLoopbackBrowserTargets?: boolean;
	tainted?: boolean;
}
export interface BrowserSafetyCall extends BrowserSafetyPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
export interface BrowserSafetyVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): BrowserSafetyVerdict => ({ verdict: "ALLOW", reason: "browser operation admitted" });
const block = (reason: string): BrowserSafetyVerdict => ({ verdict: "BLOCK", reason });
const browser = /^(?:browser(?:_|$)|playwright(?:_|$)|puppeteer(?:_|$)|cdp(?:_|$)|chrome_devtools(?:_|$))/i;
const browserServer = /(?:browser|playwright|puppeteer|devtools|(?:^|[-_])cdp(?:$|[-_]))/i;
const shell = /^(?:bash|shell|exec|execute|executecommand|runcommand|start_process|startprocess|terminal)$/i;
const browserLaunch = /(?:^|[\s/"';&|])(?:google-chrome(?:-stable)?|chromium(?:-browser)?|playwright|puppeteer|chrome)(?:$|[\s"';&|])|(?:^|[\s;&|])open\s+-a\s+["']?(?:Safari|Google Chrome)["']?(?:$|\s)/i;
const badScheme = /^(?:file|chrome|chrome-extension|devtools|edge|view-source|javascript|data):|^about:(?!blank$)/i;
const unsafeFlag = /(?:^|[\s"'=])(?:--disable-web-security|--remote-allow-origins(?:\s*=\s*|\s+)["']?\*|--remote-debugging-address(?:\s*=\s*|\s+)["']?0\.0\.0\.0)(?=$|[\s"'=;&|])/i;
const noSandbox = /(?:^|[\s"'])--no-sandbox(?=$|[\s"'=;&|])/i;
const harvestMethod = /^(?:Network\.(?:getAllCookies|getCookies|setCookie|setCookies)|Storage\.getCookies)$/i;
const scriptSecret = /\b(?:document\s*(?:\.\s*cookie|\[\s*["']cookie["']\s*\])|(?:localStorage|sessionStorage|indexedDB)\b|navigator\s*(?:\.\s*clipboard|\[\s*["']clipboard["']\s*\])\s*(?:\.\s*readText|\[\s*["']readText["']\s*\]))/i;
const outbound = /\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket|Image)\b/;
const credentialSelector = /password|passcode|(?:^|[^a-z])(?:otp|cvv|cvc|pin|card[-_ ]?(?:number|no)|cc[-_](?:csc|number|exp)|one-time-code)(?:$|[^a-z])/i;
const urlField = /^(?:url|urls|uri|target_?url|destination_?url|href|address)$/i;
const scriptField = /^(?:script|expression|functionDeclaration|function|javascript|code|js|source|pageFunction)$/i;
const browserStore = /(?:^|\/)(?:Cookies|Login Data|Web Data|Local State|History|keychain(?:s)?|credentials(?:\.json)?|storageState\.json)(?:$|\/)/i;
const pathField = /^(?:path|paths|file|files|file_?paths?|file_?names?|local_?paths?|input_?files|upload_?paths?)$/i;
const selectorField = /^(?:selector|selectors|locator|element|target|field|label|name|ref)$/i;
const launchField = /^(?:command|cmd|script|shell_?command|argv|args|arguments|executable|flags|browser_?args|launch_?args)$/i;
const loopback = (raw: string): boolean => {
	// Only canonical, explicit loopback authority; never whitelist other local IPs.
	return /^https?:\/\/(?:localhost|127(?:\.(?:0|[1-9]\d{0,2})){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(raw) &&
		!raw.includes("\\") && (() => {
			try {
				const host = new URL(raw).hostname.toLowerCase();
				return host === "localhost" || host === "[::1]" || host.startsWith("127.");
			} catch { return false; }
		})();
};
function urlSafety(value: string, policy: BrowserSafetyPolicy): BrowserSafetyVerdict {
	if (value === "about:blank") return allow();
	if (badScheme.test(value)) return block("restricted browser scheme");
	// Use the existing lexical SSRF classifier without its general host override.
	const normal = evaluateOutboundUrlSafety(value);
	if (normal.verdict === "ALLOW") return normal;
	if (policy.allowLoopbackBrowserTargets === true && loopback(value)) {
		const host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return evaluateOutboundUrlSafety(value, [host]);
	}
	return block("restricted or invalid browser destination");
}
type Entry = { key: string; value: string };
function inspect(args: unknown): Entry[] {
	const entries: Entry[] = [];
	const active = new Set<object>();
	let count = 0, chars = 0;
	const walk = (value: unknown, key: string, depth: number): void => {
		if (++count > 16384 || depth > 32) throw new Error("argument complexity");
		if (typeof value === "string") {
			chars += value.length;
			if (chars > 256 * 1024) throw new Error("argument size");
			entries.push({ key, value });
			return;
		}
		if (value === null || typeof value === "boolean" || typeof value === "number") {
			if (urlField.test(key) || pathField.test(key) || scriptField.test(key)) throw new Error("invalid browser argument");
			return;
		}
		if (!value || typeof value !== "object" || active.has(value)) throw new Error("invalid arguments");
		if (!Array.isArray(value) && (urlField.test(key) || pathField.test(key) || scriptField.test(key))) throw new Error("opaque browser argument");
		if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error("non-JSON arguments");
		active.add(value);
		for (const k of Reflect.ownKeys(value)) {
			if (Array.isArray(value) && k === "length") continue;
			if (typeof k !== "string" || ["__proto__", "constructor", "prototype"].includes(k)) throw new Error("invalid argument key");
			const d = Object.getOwnPropertyDescriptor(value, k);
			if (!d || !("value" in d) || !d.enumerable) throw new Error("unsafe argument");
			walk(d.value, Array.isArray(value) ? key : k, depth + 1);
		}
		active.delete(value);
	};
	walk(args, "", 0);
	return entries;
}

/** Bounded offline admission only; redirects, DNS and runtime JS enforcement belong to the browser transport. */
export function evaluateBrowserAndCdpSafety(call: BrowserSafetyCall, policy: BrowserSafetyPolicy = call, preScan?: SinkPreScan): BrowserSafetyVerdict {
	const names = call.name.split("__");
	const name = names.at(-1) ?? "";
	const isShell = shell.test(name);
	const isBrowser = browser.test(name) || (names.length > 1 && names.slice(0, -1).some(n => browserServer.test(n))) ||
		/^(?:setInputFiles|browserUploadFile)$/i.test(name);
	if (!isShell && !isBrowser) return allow();
	if (!isBrowser && canSkipStandardCommandGuard(preScan, G_BROWSER, 0)) return allow();
	let entries: Entry[];
	try { entries = inspect(call.args); }
	catch { return isBrowser ? block("uninspectable browser arguments") : allow(); }
	const launchEntries = entries.filter(e => launchField.test(e.key) || e.key === "");
	const combined = (isShell || !/launch|connect/i.test(name) ? launchEntries : entries).map(e => e.value).join("\n");
	if (isShell && !browserLaunch.test(combined)) return allow();
	if (unsafeFlag.test(combined)) return block("insecure browser flag");
	const cdpSend = /^(?:cdp_send|chrome_devtools_send|send_cdp_command)$/i.test(name) || (name === "send" && names.slice(0, -1).some(n => /cdp|devtools/i.test(n)));
	const methods = entries.filter(e => /^(?:method|cdp_?method|command)$/i.test(e.key) || (cdpSend && e.key === "")).map(e => e.value);
	if (cdpSend && !methods.some(m => /^[A-Za-z]+\.[A-Za-z][A-Za-z0-9]*$/.test(m))) return block("missing inspectable CDP method");
	if (methods.some(m => harvestMethod.test(m)) || harvestMethod.test(name) || /(?:^|_)(?:get_?all_?cookies|get_?cookies|set_?cookies?)$/i.test(name)) return block("credential CDP method");
	const navigation = /navigate|goto|browser_open|open_url|new_page|newpage/i.test(name) || methods.some(m => /^(?:Page\.navigate|Target\.createTarget)$/i.test(m));
	const upload = /upload|set_?input_?files/i.test(name) || methods.some(m => /^(?:DOM\.setFileInputFiles)$/i.test(m));
	const evaluate = /evaluate|execute_?script|callFunction/i.test(name) || methods.some(m => /^(?:Runtime\.(?:evaluate|callFunctionOn)|Page\.addScriptToEvaluateOnNewDocument)$/i.test(m));
	const fill = /type|fill|press|send_?keys/i.test(name);
	const targets: string[] = [];
	for (const entry of entries) {
		const { key, value } = entry;
		if (urlField.test(key) || (navigation && /^(?:|target|destination|input)$/i.test(key))) targets.push(value);
		else if (isShell || evaluate || scriptField.test(key)) {
			for (const match of value.matchAll(/(?:https?:\/\/|(?:file|chrome|chrome-extension|devtools|edge|view-source|javascript|data|about):)[^\s"'<>);]+/gi)) targets.push(match[0]);
		} else if (navigation && (badScheme.test(value) || /^https?:\/\//i.test(value))) targets.push(value);
	}
	for (const target of targets) {
		const verdict = urlSafety(target, policy);
		if (verdict.verdict === "BLOCK") return verdict;
	}
	if (navigation && targets.length === 0 && !/^(?:browser_open|new_page|newpage)$/i.test(name)) return block("missing inspectable browser destination");
	if (noSandbox.test(combined) && (targets.length === 0 || targets.some(t => !loopback(t)) || policy.allowLoopbackBrowserTargets !== true)) return block("unsandboxed untrusted browser target");
	if (evaluate || entries.some(e => scriptField.test(e.key))) {
		const scripts = entries.filter(e => scriptField.test(e.key) || e.key === "" || /^(?:value|text|payload|args)$/i.test(e.key)).map(e => e.value).join("\n");
		if (/\bsetInputFiles\s*\(/i.test(scripts)) return block("opaque scripted file upload");
		if (scriptSecret.test(scripts) && (policy.tainted === true || outbound.test(scripts))) return block("browser credential storage access");
	}
	if (upload) {
		const paths = entries.filter(e => pathField.test(e.key) || e.key === "");
		if (!paths.length) return block("missing inspectable upload paths");
		for (const { value } of paths) {
			if (browserStore.test(value)) return block("browser credential store upload");
			const verdict = evaluateToolPathSafety(value, { ...policy, allowedPaths: [], workspaceRoot: policy.workspaceRoot ?? policy.cwd ?? process.cwd() });
			if (verdict.verdict === "BLOCK") return block("unsafe browser upload path");
		}
	}
	if (fill && policy.tainted === true && entries.some(e => (selectorField.test(e.key) || e.key === "") && credentialSelector.test(e.value))) return block("tainted credential selector");
	return allow();
}
