// Playwright screenshot + interaction tool. Every HTTP(S) request made by the
// browser (navigation, redirects, subresources, XHR/fetch) is re-validated
// against private/link-local/metadata destinations; checking only the initial
// URL is insufficient for a hostile public page.
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { resolvedHostBlockedReason } from "./web-fetch.ts";

export interface BrowserAction {
	action: "click" | "type" | "press" | "wait";
	selector?: string;
	text?: string;
	key?: string;
	timeout?: number;
}

export interface BrowserJob {
	url: string;
	width: number;
	height: number;
	fullPage: boolean;
	waitMs: number;
	selector: string | null;
	output: string;
	actions: BrowserAction[];
}

const MAX_URL_LENGTH = 2_000;
const MAX_SELECTOR_CHARS = 16_384;
const MAX_ACTION_TEXT_CHARS = 100_000;
const PLAYWRIGHT_TIMEOUT_MS = 45_000;
const MAX_CHILD_OUTPUT_CHARS = 64 * 1024;
const MAX_SCREENSHOT_BYTES = 100 * 1024 * 1024;
const OUT_DIR = join(homedir(), ".svelka", "screenshots");
const PW_MODULES = join(homedir(), ".svelka", "node_modules");

const PLAYWRIGHT_RUNNER = String.raw`
const { chromium } = require('playwright');
const dns = require('node:dns').promises;
const net = require('node:net');
const fs = require('node:fs');

function blockedV4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a,b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19));
}
function blockedIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return blockedV4(ip);
  if (kind !== 6) return true;
  const s = ip.toLowerCase();
  if (s === '::1' || s === '::' || s.startsWith('fe8') || s.startsWith('fe9') ||
      s.startsWith('fea') || s.startsWith('feb') || s.startsWith('fc') || s.startsWith('fd')) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped ? blockedV4(mapped[1]) : false;
}
async function assertPublic(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') {
    throw new Error('blocked browser destination');
  }
  if (net.isIP(host)) {
    if (blockedIp(host)) throw new Error('blocked browser destination');
    return;
  }
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  if (!rows.length || rows.some(r => blockedIp(r.address))) throw new Error('blocked browser destination');
}
(async () => {
  const job = JSON.parse(fs.readFileSync(0, 'utf8'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: job.width, height: job.height } });
  await context.route('**/*', async route => {
    try {
      await assertPublic(route.request().url());
      await route.continue();
    } catch {
      await route.abort('blockedbyclient');
    }
  });
  const page = await context.newPage();
  try {
    await assertPublic(job.url);
    const response = await page.goto(job.url, { waitUntil: 'networkidle', timeout: 30000 });
    if (!response) throw new Error('navigation failed');
    await assertPublic(page.url());
    if (job.waitMs) await page.waitForTimeout(job.waitMs);
    if (job.selector) await page.waitForSelector(job.selector, { timeout: 10000 });
    for (const step of job.actions) {
      if (step.action === 'click') await page.locator(step.selector).click({ timeout: step.timeout || 10000 });
      else if (step.action === 'type') await page.locator(step.selector).fill(step.text, { timeout: step.timeout || 10000 });
      else if (step.action === 'press') await page.keyboard.press(step.key);
      else if (step.action === 'wait') {
        if (step.selector) await page.waitForSelector(step.selector, { timeout: step.timeout || 10000 });
        else await page.waitForTimeout(step.timeout || 1000);
      } else throw new Error('unsupported browser action');
      await assertPublic(page.url());
    }
    await page.screenshot({ path: job.output, fullPage: job.fullPage });
    console.log(JSON.stringify({ ok: true, title: (await page.title()).slice(0, 1000), finalUrl: page.url(), output: job.output, actions: job.actions.length }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
`;

// The screenshot script runs through `node -e`. process.execPath is the CLI
// itself (a compiled bun binary) in production, which rejects `-e`, so resolve
// an actual JavaScript runtime first: self when we already are one, otherwise
// the first executable node/bun on PATH.
export function jsRuntime(ctx: ToolContext, selfPath = process.execPath): string {
	const base = basename(selfPath).toLowerCase().replace(/\.exe$/, "");
	if (base === "node" || base === "nodejs" || base === "bun") return selfPath;
	const searchPath = ctx.env.PATH ?? process.env.PATH ?? "";
	const exe = process.platform === "win32" ? ".exe" : "";
	for (const name of ["node", "bun"]) {
		for (const dir of searchPath.split(delimiter)) {
			if (!dir) continue;
			const candidate = join(dir, `${name}${exe}`);
			try {
				const stats = statSync(candidate);
				if (stats.isFile() && (process.platform === "win32" || (stats.mode & 0o111) !== 0)) return candidate;
			} catch { /* keep looking */ }
		}
	}
	throw new Error("no JavaScript runtime (node or bun) found on PATH to run the screenshot script");
}

function childEnv(ctx: ToolContext): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { NODE_PATH: PW_MODULES };
	for (const key of [
		"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TZ", "LANG",
		"LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "USERPROFILE",
	]) {
		const value = ctx.env[key] ?? process.env[key];
		if (typeof value === "string") env[key] = value;
	}
	return env;
}

// Retains the tail of already-decoded text without splitting a surrogate pair.
function appendBounded(current: string, text: string): string {
	if (!text) return current;
	const next = current + text;
	if (next.length <= MAX_CHILD_OUTPUT_CHARS) return next;
	let start = next.length - MAX_CHILD_OUTPUT_CHARS;
	const code = next.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	return next.slice(start);
}

function runPlaywrightScript(
	job: BrowserJob,
	ctx: ToolContext,
	timeoutMs = PLAYWRIGHT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolvePromise, reject) => {
		const proc = spawn(jsRuntime(ctx), ["-e", PLAYWRIGHT_RUNNER], {
			cwd: ctx.cwd,
			env: childEnv(ctx),
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		// Decode with StringDecoder so a multi-byte UTF-8 char split across two
		// data chunks is not turned into replacement characters.
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		proc.stdout?.on("data", (chunk: Buffer) => { stdout = appendBounded(stdout, outDec.write(chunk)); });
		proc.stderr?.on("data", (chunk: Buffer) => { stderr = appendBounded(stderr, errDec.write(chunk)); });
		const killTree = (): void => {
			try {
				if (process.platform !== "win32" && proc.pid) process.kill(-proc.pid, "SIGKILL");
				else proc.kill("SIGKILL");
			} catch { /* already gone */ }
		};
		const timer = setTimeout(killTree, timeoutMs);
		ctx.signal?.addEventListener("abort", killTree, { once: true });
		const cleanup = (): void => {
			clearTimeout(timer);
			ctx.signal?.removeEventListener("abort", killTree);
		};
		proc.on("close", (code) => {
			cleanup();
			stdout = appendBounded(stdout, outDec.end());
			stderr = appendBounded(stderr, errDec.end());
			resolvePromise({ stdout, stderr, code: code ?? 1 });
		});
		proc.on("error", (error) => {
			cleanup();
			reject(error);
		});
		proc.stdin?.end(JSON.stringify(job));
	});
}

function pathInside(root: string, candidate: string): boolean {
	const rel = relative(resolve(root), resolve(candidate));
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function nearestExisting(path: string): string {
	let current = path;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

function ensureSafeOutput(output: string, cwd: string): string {
	const resolved = resolve(output);
	const lexicalRoot = pathInside(cwd, resolved)
		? resolve(cwd)
		: pathInside(OUT_DIR, resolved)
			? resolve(OUT_DIR)
			: null;
	if (!lexicalRoot) throw new Error("output must stay inside the workspace or ~/.nakata/screenshots");
	mkdirSync(lexicalRoot, { recursive: true, mode: 0o700 });
	const rootReal = realpathSync(lexicalRoot);
	const ancestorReal = realpathSync(nearestExisting(dirname(resolved)));
	if (!pathInside(rootReal, ancestorReal)) throw new Error("output path escapes through a symlink");
	mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
	if (!pathInside(rootReal, realpathSync(dirname(resolved)))) throw new Error("output parent escapes its allowed root");
	return resolved;
}

export function buildBrowserJob(
	input: Record<string, unknown>,
	cwd: string,
	output: string,
): BrowserJob {
	const url = typeof input.url === "string" ? input.url.trim() : "";
	const rawActions = input.actions === undefined ? [] : input.actions;
	if (!Array.isArray(rawActions) || rawActions.length > 50) throw new Error("actions must be an array with at most 50 items");
	const actions = rawActions.map((raw, index): BrowserAction => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`actions[${index}] must be an object`);
		const step = raw as Record<string, unknown>;
		const action = step.action;
		if (action !== "click" && action !== "type" && action !== "press" && action !== "wait") throw new Error(`actions[${index}].action is unsupported`);
		const selector = typeof step.selector === "string" && step.selector ? step.selector : undefined;
		const text = typeof step.text === "string" ? step.text : undefined;
		const key = typeof step.key === "string" && step.key ? step.key : undefined;
		if (selector && selector.length > MAX_SELECTOR_CHARS) throw new Error(`actions[${index}].selector too long`);
		if (text && text.length > MAX_ACTION_TEXT_CHARS) throw new Error(`actions[${index}].text too long`);
		if (key && key.length > 256) throw new Error(`actions[${index}].key too long`);
		const timeout = typeof step.timeout === "number" && Number.isFinite(step.timeout)
			? Math.max(1, Math.min(30_000, Math.floor(step.timeout))) : undefined;
		if ((action === "click" || action === "type") && !selector) throw new Error(`actions[${index}].selector is required`);
		if (action === "type" && text === undefined) throw new Error(`actions[${index}].text is required`);
		if (action === "press" && !key) throw new Error(`actions[${index}].key is required`);
		return { action, selector, text, key, timeout };
	});
	const width = typeof input.width === "number" ? Math.max(320, Math.min(3840, Math.floor(input.width))) : 1280;
	const height = typeof input.height === "number" ? Math.max(240, Math.min(2160, Math.floor(input.height))) : 800;
	const waitMs = typeof input.wait === "number" ? Math.max(0, Math.min(30_000, Math.floor(input.wait))) : 3000;
	const selector = typeof input.selector === "string" && input.selector.trim() ? input.selector.trim() : null;
	if (selector && selector.length > MAX_SELECTOR_CHARS) throw new Error("selector too long");
	return { url, width, height, fullPage: input.fullPage === true, waitMs, selector, output: ensureSafeOutput(output, cwd), actions };
}

function sanitizeFilename(url: string): string {
	const parsed = new URL(url);
	const host = parsed.hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
	const path = parsed.pathname.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
	return `${host}${path}_${Date.now()}.png`;
}

async function executeBrowserScreenshot(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	const url = typeof input.url === "string" ? input.url.trim() : "";
	if (!url || url.length > MAX_URL_LENGTH) return { content: "Error: invalid URL.", isError: true };
	let parsed: URL;
	try { parsed = new URL(url); } catch { return { content: "Error: invalid URL.", isError: true }; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { content: "Error: only http and https URLs are supported.", isError: true };
	const blocked = await resolvedHostBlockedReason(parsed.hostname);
	if (blocked) return { content: `Error: refusing to browse ${parsed.hostname} (${blocked}).`, isError: true };

	const outputFile = typeof input.output === "string" && input.output.trim()
		? input.output.trim()
		: join(OUT_DIR, sanitizeFilename(url));
	let finalOutput: string;
	try { finalOutput = ensureSafeOutput(resolve(ctx.cwd, outputFile), ctx.cwd); }
	catch (error) { return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true }; }
	const tempOutput = `${finalOutput}.svelka-${process.pid}-${Date.now()}.tmp.png`;
	let job: BrowserJob;
	try { job = buildBrowserJob(input, ctx.cwd, tempOutput); }
	catch (error) { return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true }; }
	try {
		const result = await runPlaywrightScript(job, ctx);
		if (result.code !== 0) return { content: `Screenshot failed (exit ${result.code}):\n${result.stderr.slice(-4_000) || result.stdout.slice(-4_000)}`, isError: true };
		const stats = lstatSync(tempOutput);
		if (!stats.isFile() || stats.isSymbolicLink() || stats.size <= 0 || stats.size > MAX_SCREENSHOT_BYTES) return { content: "Screenshot output is invalid or too large.", isError: true };
		renameSync(tempOutput, finalOutput);
		const lastLine = result.stdout.trim().split("\n").at(-1) ?? "";
		let info: { title?: unknown; finalUrl?: unknown; actions?: unknown } = {};
		try { info = JSON.parse(lastLine) as typeof info; } catch { /* screenshot is still valid */ }
		return { content: `Screenshot captured.\n- Title: ${typeof info.title === "string" ? info.title : ""}\n- URL: ${typeof info.finalUrl === "string" ? info.finalUrl : url}\n- Viewport: ${job.width}x${job.height}\n- Full page: ${job.fullPage}\n- Actions completed: ${typeof info.actions === "number" ? info.actions : 0}\n- File: ${finalOutput}` };
	} catch (error) {
		return { content: `Screenshot failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
	} finally {
		rmSync(tempOutput, { force: true });
	}
}

export const browserScreenshotTool: Tool = {
	name: "BrowserScreenshot",
	description: "Take a screenshot of a public HTTP(S) page using headless Chromium. NON-READ-ONLY: makes network requests, can interact with the page, and writes a PNG. Private/link-local/metadata destinations are blocked for navigation, redirects and subresources.",
	inputSchema: {
		type: "object",
		properties: {
			url: { type: "string", description: "Public HTTP(S) page to capture" },
			width: { type: "number", description: "Viewport width in pixels (320\u20133840)" },
			height: { type: "number", description: "Viewport height in pixels (240\u20132160)" },
			fullPage: { type: "boolean", description: "Capture the full scrollable page" },
			wait: { type: "number", description: "Wait after navigation in milliseconds (0\u201330000)" },
			selector: { type: "string", description: "Wait for this selector before capturing" },
			output: { type: "string", description: "PNG destination within the workspace or screenshot directory" },
			actions: { type: "array", description: "Optional interactions before capture", maxItems: 50, items: { type: "object", properties: { action: { type: "string", description: "Interaction to perform", enum: ["click", "type", "press", "wait"] }, selector: { type: "string", description: "Target CSS selector" }, text: { type: "string", description: "Text to type" }, key: { type: "string", description: "Keyboard key to press" }, timeout: { type: "number", description: "Interaction timeout in milliseconds" } }, required: ["action"], additionalProperties: false } },
		},
		required: ["url"],
		additionalProperties: false,
	},
	readOnly: false,
	execute: executeBrowserScreenshot,
};
