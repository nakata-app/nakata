// Svelka Advisor — ChatGPTBrowserAdvisorProvider.
//
// Implements the EXISTING AdvisorProvider interface. Browser is a dumb transport:
// it spawns the isolated driver (chatgpt-driver.ts), which opens the user's
// authenticated ChatGPT conversation, sends the TINY trigger, and returns the
// assistant reply text. This provider then parses the fenced verdict with the
// strict schema parser (checkpoint-id matched, malformed rejected).
//
// The advisor core never imports this file; the runtime factory selects it by id.
// It knows NOTHING that the core shouldn't: no evidence is sent through the
// browser (Sol pulls it via the inbound MCP server). Failures never deadlock the
// worker — timeout + AbortSignal bound the spawn, and any failure throws so the
// CheckpointRunner applies advisor.failureMode.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AdvisorContext } from "../context.ts";
import { buildEvidencePacket, type EvidencePacketBudget } from "../evidence-packet.ts";
import { buildTriggerMessage } from "../protocol.ts";
import type { AdvisorProvider } from "../provider.ts";
import type {
	AdvisorCheckpoint,
	AdvisorRequestOptions,
	AdvisorVerdict,
} from "../types.ts";
import { parseVerdict, VERDICT_CLOSE, VERDICT_OPEN } from "../verdict-schema.ts";
import {
	CHATGPT_DRIVER_SCRIPT,
	type ChatGptDriverJob,
	type ChatGptDriverResult,
} from "./chatgpt-driver.ts";

/** Where Playwright is installed (shared with browser-screenshot.ts). */
const PW_MODULES = join(homedir(), ".svelka", "node_modules");
const DEFAULT_PROFILE_DIR = join(homedir(), ".svelka", "advisor-chatgpt-profile");
const DEFAULT_CONVERSATION_URL = "https://chatgpt.com/";

export interface ChatGptBrowserOptions {
	/** Persistent profile dir (user logs in once). */
	profileDir?: string;
	/** Dedicated advisor conversation URL. Default: chatgpt.com root. */
	conversationUrl?: string;
	/** Headless. Default false so the user can log in / observe. */
	headless?: boolean;
	/** Path to node_modules containing playwright. */
	playwrightModules?: string;
	/**
	 * M2.2 CDP-attach endpoint, e.g. "http://127.0.0.1:9222". When set, the
	 * provider ATTACHES to the user's already-authenticated Chrome instead of
	 * launching its own context (which Cloudflare blocks). The user starts Chrome
	 * with --remote-debugging-port themselves.
	 */
	cdpEndpoint?: string;
	/**
	 * M2.2 evidence source. When set (and the MCP path is unavailable), the
	 * provider builds a bounded, deterministic, secret-safe evidence packet from
	 * this context and sends it as the review message. When absent, it falls back
	 * to the tiny checkpoint-id trigger (MCP-era path).
	 */
	evidenceContext?: AdvisorContext;
	/** Optional byte/token budget override for the evidence packet. */
	evidenceBudget?: EvidencePacketBudget;
	/** Injectable spawn for tests (defaults to node:child_process spawn). */
	spawnImpl?: typeof spawn;
}

/** Thrown when the browser transport cannot run at all (degrade → failureMode). */
export class ChatGptBrowserUnavailableError extends Error {}

export class ChatGptBrowserAdvisorProvider implements AdvisorProvider {
	readonly id = "chatgpt-browser";
	private readonly profileDir: string;
	private readonly conversationUrl: string;
	private readonly headless: boolean;
	private readonly pwModules: string;
	private readonly cdpEndpoint?: string;
	private readonly evidenceContext?: AdvisorContext;
	private readonly evidenceBudget?: EvidencePacketBudget;
	private readonly spawnImpl: typeof spawn;

	constructor(opts: ChatGptBrowserOptions = {}) {
		this.profileDir = opts.profileDir ?? DEFAULT_PROFILE_DIR;
		this.conversationUrl = opts.conversationUrl ?? DEFAULT_CONVERSATION_URL;
		this.headless = opts.headless ?? false;
		this.pwModules = opts.playwrightModules ?? PW_MODULES;
		this.cdpEndpoint = opts.cdpEndpoint;
		this.evidenceContext = opts.evidenceContext;
		this.evidenceBudget = opts.evidenceBudget;
		this.spawnImpl = opts.spawnImpl ?? spawn;
	}

	/** True when Playwright is resolvable — used to degrade gracefully. */
	isAvailable(): boolean {
		return existsSync(join(this.pwModules, "playwright", "package.json"));
	}

	async requestReview(
		checkpoint: AdvisorCheckpoint,
		options: AdvisorRequestOptions = {},
	): Promise<AdvisorVerdict> {
		if (!this.isAvailable()) {
			throw new ChatGptBrowserUnavailableError(
				`playwright not found under ${this.pwModules}; cannot drive ChatGPT`,
			);
		}
		if (options.signal?.aborted) throw new Error("chatgpt-browser: aborted before start");

		const timeoutMs = options.timeoutMs ?? 180_000;
		// M2.2: when an evidence context is wired (no-MCP path), send a bounded
		// deterministic evidence packet; otherwise the tiny trigger (MCP-era).
		const reviewMessage = this.evidenceContext
			? buildEvidencePacket(this.evidenceContext, checkpoint.id, this.evidenceBudget).text
			: undefined;
		const job: ChatGptDriverJob = {
			profileDir: this.profileDir,
			conversationUrl: this.conversationUrl,
			trigger: buildTriggerMessage(checkpoint.id),
			openMarker: VERDICT_OPEN,
			closeMarker: VERDICT_CLOSE,
			headless: this.headless,
			timeoutMs,
			...(this.cdpEndpoint ? { cdpEndpoint: this.cdpEndpoint } : {}),
			...(reviewMessage ? { reviewMessage } : {}),
		};

		const result = await this.runDriver(job, timeoutMs, options.signal);

		if (!result.ok) {
			if (result.needsLogin) {
				throw new Error(
					"chatgpt-browser: not logged in. Open the advisor profile once and sign in to ChatGPT.",
				);
			}
			throw new Error(`chatgpt-browser: ${result.error ?? "driver failed"}`);
		}
		if (!result.replyText) throw new Error("chatgpt-browser: empty reply");

		const parsed = parseVerdict(result.replyText, checkpoint.id, this.id);
		if (!parsed.ok) {
			throw new Error(`chatgpt-browser: ${parsed.error}`);
		}
		return parsed.verdict;
	}

	/** Spawn the driver child process; bound by timeout + abort. Never hangs. */
	private runDriver(
		job: ChatGptDriverJob,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<ChatGptDriverResult> {
		return new Promise((resolve, reject) => {
			const proc = this.spawnImpl("node", ["-e", CHATGPT_DRIVER_SCRIPT], {
				env: { ...process.env, NODE_PATH: this.pwModules },
				stdio: ["pipe", "pipe", "pipe"],
				// Hard cap slightly above the driver's own budget so the child is
				// reaped even if it wedges.
				timeout: timeoutMs + 5_000,
			});
			let stdout = "";
			let stderr = "";
			// StringDecoder keeps a multi-byte UTF-8 char split across chunks intact.
			const stdoutDecoder = new StringDecoder("utf8");
			const stderrDecoder = new StringDecoder("utf8");
			proc.stdout?.on("data", (d: Buffer) => (stdout += stdoutDecoder.write(d)));
			proc.stderr?.on("data", (d: Buffer) => (stderr += stderrDecoder.write(d)));

			const onAbort = (): void => {
				proc.kill("SIGTERM");
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const cleanup = (): void => signal?.removeEventListener("abort", onAbort);

			proc.on("close", () => {
				cleanup();
				stdout += stdoutDecoder.end();
				stderr += stderrDecoder.end();
				if (signal?.aborted) return reject(new Error("chatgpt-browser: aborted"));
				const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
				try {
					resolve(JSON.parse(line) as ChatGptDriverResult);
				} catch {
					resolve({ ok: false, error: `driver produced no result${stderr ? `: ${stderr.trim()}` : ""}` });
				}
			});
			proc.on("error", (err) => {
				cleanup();
				reject(err);
			});
			proc.stdin?.end(JSON.stringify(job));
		});
	}
}
