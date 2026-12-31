// Svelka Advisor — ChatGptNativeAxAdvisorProvider (M2.5 production).
//
// Canonical browser transport: native macOS AXUIElement via a spawned Swift
// helper (ax-helper.swift.ts). Implements the EXISTING AdvisorProvider interface;
// the runtime factory selects it by id. No AppleScript/System Events transport,
// no CDP/Playwright/MCP, no coordinate automation, no cookie/token/profile reads.
//
// Flow: checkpoint → bounded evidence packet (evidence-packet.ts) with a unique
// correlation nonce → spawn helper (strict JSON-lines) → helper does brief
// foreground write+send then background lifecycle + correlated read → strict
// <SVELKA_ADVISOR_VERDICT> parse → returned to CheckpointRunner/gate.
//
// Invariants enforced here (helper enforces the AX-side ones):
//   • unique nonce per request; user-echo can never be accepted as the verdict.
//   • honor options.signal + options.timeoutMs; reject (never hang) → failureMode.
//   • serialize concurrent requests (one Chrome, one composer) via a mutex chain.
//   • helper crash/hang/malformed JSON → throw → runner applies failureMode.
//   • --force-renderer-accessibility prerequisite detected; actionable error.
//   • never auto-restart Chrome.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AdvisorContext } from "../context.ts";
import { buildEvidencePacket, type EvidencePacketBudget } from "../evidence-packet.ts";
import { AX_HELPER_PROTOCOL_VERSION, AX_HELPER_SWIFT } from "../native/ax-helper.swift.ts";
import type { AdvisorProvider } from "../provider.ts";
import type { AdvisorCheckpoint, AdvisorRequestOptions, AdvisorVerdict } from "../types.ts";
import { parseVerdict, VERDICT_OPEN } from "../verdict-schema.ts";

const CACHE_DIR = join(homedir(), ".svelka", "advisor-native");

export interface ChatGptNativeAxOptions {
	/** Evidence source; the packet is built from this per checkpoint. */
	evidenceContext?: AdvisorContext;
	evidenceBudget?: EvidencePacketBudget;
	/** Composer AX description to match. Default "Chat with ChatGPT". */
	composerDesc?: string;
	/** Send-button AX description to match. Default "Send prompt". */
	sendMarkerDesc?: string;
	/** Where to cache the compiled helper. Test override. */
	cacheDir?: string;
	/** Injectable spawn for tests (defaults to real child_process.spawn). */
	spawnImpl?: typeof spawn;
	/** Test hook: force isAvailable()/helper without a real macOS+swiftc+Chrome. */
	testForceAvailable?: boolean;
	/** Test hook: bypass real swiftc compile, use this binary path. */
	testHelperBin?: string;
}

/** Thrown when the native transport cannot run (→ runner applies failureMode). */
export class NativeAxUnavailableError extends Error {}

// One-at-a-time serialization across all instances (single Chrome/composer).
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn, fn);
	chain = run.catch(() => undefined);
	return run;
}

export class ChatGptNativeAxAdvisorProvider implements AdvisorProvider {
	readonly id = "chatgpt-native-ax";
	private readonly opts: ChatGptNativeAxOptions;
	private readonly cacheDir: string;
	private readonly spawnImpl: typeof spawn;

	constructor(opts: ChatGptNativeAxOptions = {}) {
		this.opts = opts;
		this.cacheDir = opts.cacheDir ?? CACHE_DIR;
		this.spawnImpl = opts.spawnImpl ?? spawn;
	}

	/** True on macOS with swiftc available — used for graceful degrade. */
	isAvailable(): boolean {
		if (this.opts.testForceAvailable) return true;
		if (process.platform !== "darwin") return false;
		try {
			execFileSync("/usr/bin/xcrun", ["--find", "swiftc"], { stdio: "ignore" });
			return true;
		} catch {
			try {
				execFileSync("/usr/bin/swiftc", ["--version"], { stdio: "ignore" });
				return true;
			} catch {
				return false;
			}
		}
	}

	/** Detect the --force-renderer-accessibility prerequisite on the running Chrome. */
	static chromeAxFlagPresent(): boolean {
		try {
			const out = execFileSync("/bin/ps", ["axo", "command"], { encoding: "utf8" });
			return out
				.split("\n")
				.some(
					(l) =>
						l.includes("Google Chrome") &&
						!l.includes("Helper") &&
						l.includes("--force-renderer-accessibility"),
				);
		} catch {
			return false;
		}
	}

	/** Compile the helper once; cache by source hash. Returns the binary path. */
	private ensureHelper(): string {
		mkdirSync(this.cacheDir, { recursive: true });
		const hash = createHash("sha256").update(AX_HELPER_SWIFT).digest("hex").slice(0, 16);
		const src = join(this.cacheDir, `ax-helper-${hash}.swift`);
		const bin = join(this.cacheDir, `ax-helper-${hash}`);
		if (existsSync(bin) && statSync(bin).size > 0) return bin;
		writeFileSync(src, AX_HELPER_SWIFT, "utf8");
		execFileSync(
			"/usr/bin/swiftc",
			["-O", src, "-o", bin, "-framework", "ApplicationServices", "-framework", "AppKit"],
			{ stdio: "pipe" },
		);
		return bin;
	}

	async requestReview(
		checkpoint: AdvisorCheckpoint,
		options: AdvisorRequestOptions = {},
	): Promise<AdvisorVerdict> {
		if (!this.isAvailable()) {
			throw new NativeAxUnavailableError(
				"native AX transport unavailable (needs macOS + swiftc)",
			);
		}
		if (options.signal?.aborted) throw new Error("native-ax: aborted before start");
		if (!ChatGptNativeAxAdvisorProvider.chromeAxFlagPresent()) {
			throw new NativeAxUnavailableError(
				"Chrome is not running with --force-renderer-accessibility. " +
					"Quit Chrome and relaunch it with that flag, then open the advisor tab.",
			);
		}
		if (!this.opts.evidenceContext) {
			throw new NativeAxUnavailableError("native-ax: no evidence context configured");
		}

		const timeoutMs = options.timeoutMs ?? 240_000;
		const nonce = `NAX-${randomUUID().slice(0, 8)}`;
		// Bounded evidence packet + a correlation instruction with the nonce.
		const packet = buildEvidencePacket(this.opts.evidenceContext, checkpoint.id, this.opts.evidenceBudget);
		const message =
			`SVELKA_ADVISOR_REVIEW correlation=${nonce}\n${packet.text}\n` +
			`Include the exact token ${nonce} inside your ${VERDICT_OPEN} block's checkpointId-adjacent summary so the bridge can correlate this reply.`;

		const bin = this.opts.testHelperBin ?? this.ensureHelper();
		return serialize(() => this.runHelper(bin, checkpoint, message, nonce, timeoutMs, options.signal));
	}

	private runHelper(
		bin: string,
		checkpoint: AdvisorCheckpoint,
		message: string,
		nonce: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AdvisorVerdict> {
		return new Promise<AdvisorVerdict>((resolve, reject) => {
			const child = this.spawnImpl(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
			let stdout = "";
			let settled = false;
			const done = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				try {
					child.kill("SIGKILL");
				} catch {
					/* already gone */
				}
				fn();
			};
			const timer = setTimeout(
				() => done(() => reject(new Error(`native-ax: helper timeout after ${timeoutMs}ms`))),
				timeoutMs,
			);
			const onAbort = () => done(() => reject(new Error("native-ax: aborted")));
			signal?.addEventListener("abort", onAbort);

			child.on("error", (e) => done(() => reject(new Error(`native-ax: spawn failed: ${e.message}`))));
			const stdoutDecoder = new StringDecoder("utf8");
			child.stdout?.on("data", (d: Buffer) => {
				// StringDecoder keeps a multi-byte char split across stdout chunks intact.
				stdout += stdoutDecoder.write(d);
			});
			child.on("close", () => {
				stdout += stdoutDecoder.end();
				done(() => {
					const line = stdout.split("\n").find((l) => l.trim().startsWith("{"));
					if (!line) {
						reject(new Error("native-ax: no protocol line from helper"));
						return;
					}
					let res: Record<string, unknown>;
					try {
						res = JSON.parse(line) as Record<string, unknown>;
					} catch {
						reject(new Error("native-ax: malformed helper JSON"));
						return;
					}
					if (res.v !== AX_HELPER_PROTOCOL_VERSION) {
						reject(new Error(`native-ax: protocol version mismatch (${String(res.v)})`));
						return;
					}
					if (res.ok !== true) {
						reject(new Error(`native-ax: ${String(res.stage)}: ${String(res.error)}`));
						return;
					}
					const reply = typeof res.reply === "string" ? res.reply : "";
					// User-echo rejection: the reply must NOT be the request we sent.
					if (reply.trim() === message.trim() || reply.length === 0) {
						reject(new Error("native-ax: reply missing or equals request echo"));
						return;
					}
					const parsed = parseVerdict(reply, checkpoint.id, this.id);
					if (!parsed.ok) {
						// Fail-closed: a reply that does not parse to a valid verdict is
						// rejected (the runner applies failureMode). The error string is
						// bounded and carries no raw reply content (which may include
						// echoed evidence), so nothing sensitive is surfaced.
						reject(new Error(`native-ax: verdict parse failed: ${parsed.error}`));
						return;
					}
					// Correlation is enforced two ways and BOTH must hold:
					//  1. temporal: the helper extracted the verdict only from message
					//     nodes that appeared AFTER our send (new-node diff).
					//  2. semantic: parseVerdict REQUIRES the block's checkpointId to
					//     equal THIS checkpoint.id (stale/mismatched replies rejected).
					// parsed.verdict.checkpointId === checkpoint.id is guaranteed by the
					// parser; assert it explicitly as the correlation boundary. (The
					// per-request nonce is carried into the message for the human/model
					// and for the helper's new-node scan; we do not require the model to
					// echo it verbatim inside the JSON block.)
					if (parsed.verdict.checkpointId !== checkpoint.id) {
						reject(new Error("native-ax: verdict checkpointId does not correlate"));
						return;
					}
					resolve(parsed.verdict);
				});
			});

			// Write the request (strict JSON-lines) and close stdin.
			const req = JSON.stringify({
				v: AX_HELPER_PROTOCOL_VERSION,
				op: "review",
				nonce,
				message,
				composerDesc: this.opts.composerDesc ?? "Chat with ChatGPT",
				sendMarkerDesc: this.opts.sendMarkerDesc ?? "Send prompt",
				genTimeoutMs: Math.max(10_000, timeoutMs - 5_000),
			});
			try {
				child.stdin?.write(`${req}\n`);
				child.stdin?.end();
			} catch (e) {
				done(() => reject(new Error(`native-ax: stdin write failed: ${(e as Error).message}`)));
			}
		});
	}
}
