import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { existsSync } from "node:fs";
import { WIRE_BIN } from "./wire.ts";

/** wire listen is spawned with stdin ignored, stdout+stderr piped. */
type WireChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * A parsed inbound Wire message. Heartbeats and the "Listening as ..." banner
 * are not messages and never become one of these.
 */
export interface WireMessage {
	kind: "ask" | "delegate" | "share" | "reply";
	from: string;
	/**
	 * This inbound message's OWN id (the Wire message id), when the relay's
	 * display line carried it as `#<id>`. Distinct from `from` (the sender) and
	 * from `replyTo` (what this message answers). Used to thread a correlated
	 * reply back: an autonomous reply sets `reply_to = <this id>`. Undefined for
	 * legacy lines with no id (backward compatible).
	 */
	id?: string;
	/**
	 * When THIS message is itself a reply, the id of the request it answers
	 * (`re:<id>` in the display line). Lets the origin resolve which of several
	 * concurrent pending requests this reply completes. Never substituted by
	 * `from` — peer identity is not request identity.
	 */
	replyTo?: string;
	status?: "acknowledged" | "completed" | "failed";
	/** Ontology share class (decision/fact/artifact/preference), share only. */
	shareType?: string;
	text: string;
}

export interface DelegationRequest {
	task: string;
	acceptance: string[];
	replyTo?: string;
}

/** Parse the optional compact JSON contract carried by a delegate message. */
export function parseDelegation(text: string): DelegationRequest | null {
	try {
		const value: unknown = JSON.parse(text);
		if (!value || typeof value !== "object" || Array.isArray(value))
			return null;
		const record = value as Record<string, unknown>;
		if (
			typeof record.task !== "string" ||
			!record.task.trim() ||
			!Array.isArray(record.acceptance) ||
			record.acceptance.length === 0 ||
			!record.acceptance.every(
				(item) => typeof item === "string" && item.trim(),
			)
		) {
			return null;
		}
		if (record.replyTo !== undefined && typeof record.replyTo !== "string")
			return null;
		return {
			task: record.task.trim(),
			acceptance: record.acceptance.map((item) => item.trim()),
			replyTo:
				typeof record.replyTo === "string" ? record.replyTo.trim() : undefined,
		};
	} catch {
		return null;
	}
}

/**
 * Parse one stdout line from `wire listen` / `wire inbox` into a WireMessage.
 * The Rust `display()` prints exactly one of:
 *   [ASK <from> #<id>] <payload>
 *   [DELEGATE <from> #<id>] <task>
 *   [SHARE:<Type> <from> #<id>] <content>
 *   [REPLY <from> #<id> re:<replyTo>] <payload>
 *   [HB <id>@<host>]          (heartbeat, ignored)
 *   Listening as <id>...      (banner, ignored)
 * The `#<id>` and `re:<replyTo>` suffixes are optional: legacy lines without
 * them still parse (id/replyTo left undefined). Returns null for anything that
 * is not a deliverable message.
 */
export function parseWireLine(line: string): WireMessage | null {
	const trimmed = stripAnsi(line).trimEnd();
	if (trimmed.trimStart().startsWith("{")) {
		try {
			const raw = JSON.parse(trimmed);
			if (!raw || typeof raw !== "object" || typeof raw.from !== "string") return null;
			const kind = raw.type;
			if (!["ask", "delegate", "share", "reply"].includes(kind)) return null;
			const text = kind === "delegate" ? raw.task : kind === "share" ? raw.content : raw.payload;
			if (typeof text !== "string") return null;
			const rawShareType =
				typeof raw.share_type === "string" ? raw.share_type : undefined;
			const shareType = rawShareType
				? rawShareType.charAt(0).toUpperCase() + rawShareType.slice(1)
				: undefined;
			return { kind, from: raw.from, text,
				id: typeof raw.id === "string" ? raw.id : undefined,
				replyTo: typeof raw.reply_to === "string" ? raw.reply_to : undefined,
				shareType,
				status: ["acknowledged", "completed", "failed"].includes(raw.status) ? raw.status : undefined };
		} catch { return null; }
	}
	// The wire binary's display() prefixes every line with a coloured marker
	// (`● [ASK …]`, `✓ auto-replied …`) and paints the id/dim tokens with ANSI
	// codes. Strip both the marker prefix and the colour codes so the bracket
	// grammar parses regardless of terminal colouring.
	const bracket = trimmed.indexOf("[");
	if (bracket < 0) return null;
	const close = trimmed.indexOf("]", bracket);
	if (close < 0) return null;
	const tag = stripAnsi(trimmed.slice(bracket + 1, close));
	const text = stripAnsi(trimmed.slice(close + 1)).replace(/^ /, "");
	// tag is "ASK <from> [#id] [re:replyTo]", "DELEGATE ...", "REPLY ...",
	// "SHARE:<Type> ...", or "HB <id>@<host>".
	const sp = tag.indexOf(" ");
	if (sp < 0) return null;
	const head = tag.slice(0, sp);
	// Split the remainder into the sender plus optional #id / re:replyTo tokens.
	// The sender is the FIRST token; a `#<id>` token gives the message id and a
	// `re:<id>` token gives the correlation target. Anything else stays part of
	// the sender token (senders are single-token hex ids, so this is safe).
	const rest = tag.slice(sp + 1).trim();
	if (!rest) return null;
	const tokens = rest.split(/\s+/);
	const from = tokens[0];
	if (!from) return null;
	let id: string | undefined;
	let replyTo: string | undefined;
	for (const tok of tokens.slice(1)) {
		if (tok.startsWith("#")) id = tok.slice(1) || undefined;
		else if (tok.startsWith("re:")) replyTo = tok.slice(3) || undefined;
	}
	if (head === "ASK") return { kind: "ask", from, id, replyTo, text };
	if (head === "DELEGATE") return { kind: "delegate", from, id, replyTo, text };
	if (head === "REPLY") return { kind: "reply", from, id, replyTo, text };
	if (head.startsWith("SHARE:")) {
		return { kind: "share", from, id, replyTo, shareType: head.slice(6), text };
	}
	return null; // HB and anything unrecognized
}

/** Strip ANSI SGR colour codes (used before parsing wire display lines). */
function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function isWireReadyLine(line: string, expectedAgent: string): boolean {
	const trimmed = stripAnsi(line).trim();
	if (!trimmed.startsWith("{")) return false;
	try {
		const raw = JSON.parse(trimmed);
		return raw?.type === "ready" && raw?.id === expectedAgent;
	} catch {
		return false;
	}
}

/** Render a WireMessage as the one-line steering string folded into a turn. */
export function formatWireMessage(m: WireMessage): string {
	const who = m.from;
	if (m.kind === "share") {
		return `[wire ${who} · ${m.shareType ?? "share"}] ${m.text}`;
	}
	return `[wire ${who} · ${m.kind}] ${m.text}`;
}

export interface IdleWakeBudget {
	/** Minimum ms between two wakes (debounces a burst). */
	minGapMs: number;
	/** Sliding window over which wakes are counted. */
	windowMs: number;
	/** Max wakes allowed inside the window (the ping-pong brake). */
	maxPerWindow: number;
}

/**
 * Pure idle-wake rate-limit decision. Given the timestamps of prior wakes and
 * the current time, decide whether to wake now and return the pruned timestamp
 * list to persist. The ping-pong brake lives HERE, not in the message kind: the
 * wire binary delivers an autonomous reply as an ask, so two idle agents could
 * answer each other forever; capping wakes-per-window stops the loop while the
 * queue holds any surplus for the user. Kept pure so it is unit-testable.
 */
export function decideIdleWake(
	wakeTimes: readonly number[],
	now: number,
	budget: IdleWakeBudget,
): { wake: boolean; nextTimes: number[] } {
	const recent = wakeTimes.filter((t) => now - t < budget.windowMs);
	const lastWake = recent.at(-1) ?? Number.NEGATIVE_INFINITY;
	if (now - lastWake < budget.minGapMs)
		return { wake: false, nextTimes: recent };
	if (recent.length >= budget.maxPerWindow)
		return { wake: false, nextTimes: recent };
	return { wake: true, nextTimes: [...recent, now] };
}

export interface WireListenerOptions {
	/** Deliver immediately through onInbound without retaining an inbox. */
	directPush?: boolean;
	agent: string;
	relay?: string;
	/** Buffered message warning threshold; accepted work is never dropped. Default 100. */
	maxQueue?: number;
	/** Backoff base in ms for reconnect. Default 1000. */
	reconnectBaseMs?: number;
	/** Injected spawner for tests. Defaults to spawning the real wire binary. */
	spawnFn?: (args: string[]) => WireChild;
	/** Injected binary-exists check for tests. */
	binExists?: (path: string) => boolean;
	/** Optional error sink for surfacing crashes/reconnects to /wire status. */
	onError?: (message: string) => void;
	/**
	 * Optional idle-wake sink. Fired ONLY for `ask`/`delegate` messages (a peer
	 * asking something or handing off a task) so the TUI can wake an idle session
	 * and run a turn. `reply`/`share` never fire it: replies would ping-pong two
	 * agents forever and shares are passive context. The message is still queued
	 * regardless, so a running turn folds it in as usual.
	 */
	onWake?: (msg: WireMessage) => void;
	/**
	 * Optional live-arrival sink. Fired for EVERY accepted message the moment
	 * it lands (ask/delegate/reply/share), so the TUI can surface it instantly
	 * on screen instead of waiting for a turn boundary or a manual inbox open.
	 */
	onInbound?: (msg: WireMessage) => void;
	/** Admission gate applied before queueing or waking. Default accepts all. */
	accept?: (msg: WireMessage) => boolean;
	/** Claim execution ownership before request queue admission. */
	claimRequest?: (msg: WireMessage) => boolean;
}

type ListenerStatus = "stopped" | "starting" | "listening" | "reconnecting";

/**
 * Long-lived background `wire listen` process. Parses each stdout line into a
 * WireMessage and buffers it; drain() empties the buffer at a safe turn
 * boundary. Never blocks the agent loop and never spends tokens on its own; the
 * cost is only paid when a queued message is folded into an already-running
 * turn. Reconnects with capped backoff if the relay drops.
 */
export class WireListener {
	private readonly directPush: boolean;
	private readonly agent: string;
	private readonly relay: string | undefined;
	private readonly maxQueue: number;
	private readonly reconnectBaseMs: number;
	private readonly spawnFn: (args: string[]) => WireChild;
	private readonly binExists: (path: string) => boolean;
	private readonly onError: (message: string) => void;
	private readonly onWake: (msg: WireMessage) => void;
	private readonly onInbound: (msg: WireMessage) => void;
	private readonly accept: (msg: WireMessage) => boolean;
	private readonly claimRequest: (msg: WireMessage) => boolean;
	private readonly seenIds = new Set<string>();
	private readonly unownedRequests = new WeakSet<WireMessage>();

	private child: WireChild | null = null;
	private queue: WireMessage[] = [];
	private readonly pushedReplies = new Map<string, WireMessage>();
	private stdoutBuf = "";
	private stopped = true;
	private status: ListenerStatus = "stopped";
	private attempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private lastError: string | null = null;

	constructor(opts: WireListenerOptions) {
		this.directPush = opts.directPush ?? false;
		this.agent = opts.agent;
		this.relay = opts.relay;
		this.maxQueue = opts.maxQueue ?? 100;
		this.reconnectBaseMs = opts.reconnectBaseMs ?? 1000;
		this.binExists = opts.binExists ?? existsSync;
		this.onError = opts.onError ?? (() => {});
		this.onWake = opts.onWake ?? (() => {});
		this.onInbound = opts.onInbound ?? (() => {});
		this.accept = opts.accept ?? (() => true);
		this.claimRequest = opts.claimRequest ?? (() => true);
		this.spawnFn =
			opts.spawnFn ??
			((args) =>
				spawn(WIRE_BIN, args, {
					stdio: ["ignore", "pipe", "pipe"],
				}) as WireChild);
	}

	/** Start listening. Idempotent: a second start() while running is a no-op. */
	start(): void {
		if (!this.stopped) return;
		if (!this.binExists(WIRE_BIN)) {
			this.lastError = `Wire binary not found at ${WIRE_BIN}`;
			this.onError(this.lastError);
			return;
		}
		this.stopped = false;
		this.attempts = 0;
		this.spawnChild();
	}

	private spawnChild(): void {
		if (this.stopped) return;
		this.status = this.attempts === 0 ? "starting" : "reconnecting";
		const args = ["listen", "--id", this.agent, "--json"];
		if (this.relay) args.push("--relay", this.relay);
		let child: WireChild;
		try {
			child = this.spawnFn(args);
		} catch (err) {
			this.lastError = `spawn failed: ${String(err)}`;
			this.onError(this.lastError);
			this.scheduleReconnect();
			return;
		}
		this.child = child;
		this.stdoutBuf = "";

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (!this.stopped && this.child === child) this.onStdout(chunk);
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (this.stopped || this.child !== child) return;
			const t = String(chunk).trim();
			if (t) {
				this.lastError = t;
				this.onError(t);
			}
		});
		child.on("error", (err) => {
			if (this.stopped || this.child !== child) return;
			this.lastError = `process error: ${String(err)}`;
			this.onError(this.lastError);
		});
		child.on("exit", () => {
			if (this.child !== child) return;
			this.child = null;
			if (this.stopped) return;
			// Unexpected exit (relay dropped, crash): reconnect with backoff.
			this.scheduleReconnect();
		});
	}

	private onStdout(chunk: string): void {
		this.stdoutBuf += chunk;
		let nl = this.stdoutBuf.indexOf("\n");
		while (nl >= 0) {
			const line = this.stdoutBuf.slice(0, nl);
			this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
			// The banner is printed at the START of the line ("Listening as <id>...").
			// Match startsWith, NOT includes: a real message payload can contain the
			// substring "Listening as " and must not be mistaken for the banner and
			// dropped. Messages always begin with "[".
			if (
				stripAnsi(line).trimStart().startsWith("Listening as ") ||
				isWireReadyLine(line, this.agent)
			) {
				// Text banner or JSON ready event: reset backoff, mark healthy.
				this.status = "listening";
				this.lastError = null;
				this.attempts = 0;
			} else {
				const msg = parseWireLine(line);
				if (msg) {
					this.status = "listening";
					this.attempts = 0;
					this.enqueue(msg);
				}
			}
			nl = this.stdoutBuf.indexOf("\n");
		}
	}

	private enqueue(msg: WireMessage): void {
		if (!this.accept(msg)) return;
		const key = msg.id ? `${msg.from}:${msg.id}` : undefined;
		if (key && this.seenIds.has(key)) return;
		if (key) {
			this.seenIds.add(key);
			if (this.seenIds.size > 10_000) this.seenIds.delete(this.seenIds.values().next().value!);
		}
		const request = msg.kind === "ask" || msg.kind === "delegate";
		if (request) {
			try {
				if (!this.claimRequest(msg)) this.unownedRequests.add(msg);
			} catch (error) {
				this.unownedRequests.add(msg);
				this.lastError = `Wire request ownership failed: ${String(error)}`;
				this.onError(this.lastError);
			}
		}
		if (this.directPush) {
			if (msg.kind === "reply" && msg.replyTo && !isWireAcknowledgement(msg)) {
				this.pushedReplies.set(`${msg.from}:${msg.replyTo}`, msg);
				if (this.pushedReplies.size > 1000) this.pushedReplies.delete(this.pushedReplies.keys().next().value!);
			}
			if (this.unownedRequests.has(msg)) return;
			try { this.onInbound(msg); } catch (error) {
				this.lastError = `Wire push handler failed: ${String(error)}`;
				this.onError(this.lastError);
			}
			return;
		}
		if (!this.unownedRequests.has(msg)) this.queue.push(msg);
		if (this.queue.length === this.maxQueue + 1) {
			this.lastError = `Wire queue exceeds ${this.maxQueue} messages; pending messages retained`;
			this.onError(this.lastError);
		}
		// Live-arrival: surface EVERY accepted message immediately (the UI
		// renders it as a system line), independent of turn boundaries.
		try {
			this.onInbound(msg);
		} catch {
			/* a UI sink crash must never kill the listener child */
		}
		// Idle-wake: only a direct ask/handoff should rouse an idle session. A
		// reply must NOT (two agents would auto-reply to each other forever); a
		// share is passive. The message is already queued above either way.
		if (request && !this.unownedRequests.has(msg)) {
			try { this.onWake(msg); } catch (error) {
				this.lastError = `Wire wake handler failed: ${String(error)}`;
				this.onError(this.lastError);
			}
		}
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer) return;
		this.attempts += 1;
		const delay = Math.min(
			this.reconnectBaseMs * 2 ** Math.min(this.attempts - 1, 5),
			30_000,
		);
		this.status = "reconnecting";
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.spawnChild();
		}, delay);
	}

	/** Empty and return the buffered messages. Called at each turn boundary. */
	drain(): WireMessage[] {
		if (this.queue.length === 0) return [];
		const out = this.queue;
		this.queue = [];
		return out;
	}

	/** Drain as ready-to-fold steering strings (what the agent loop consumes). */
	drainStrings(): string[] {
		return this.drain()
			.filter((msg) => !this.unownedRequests.has(msg))
			.map(formatWireMessage);
	}

	/** Passive inbox context cannot consume another agent's pending work. */
	drainPassive(limit = Number.POSITIVE_INFINITY): WireMessage[] {
		const out: WireMessage[] = [];
		this.queue = this.queue.filter((msg) => {
			if ((msg.kind === "share" || msg.kind === "reply") && out.length < limit) {
				out.push(msg); return false;
			}
			return true;
		});
		return out;
	}

	takeNextRequest(): WireMessage | null {
		const index = this.queue.findIndex((msg) =>
			(msg.kind === "ask" || msg.kind === "delegate") && !this.unownedRequests.has(msg));
		return index < 0 ? null : this.queue.splice(index, 1)[0] ?? null;
	}

	hasPendingRequest(): boolean {
		return this.queue.some((msg) => (msg.kind === "ask" || msg.kind === "delegate") && !this.unownedRequests.has(msg));
	}

	takeReply(from: string, replyTo: string): WireMessage | null {
		const pushed = this.pushedReplies.get(`${from}:${replyTo}`);
		if (pushed) { this.pushedReplies.delete(`${from}:${replyTo}`); return pushed; }
		const index = this.queue.findIndex((msg) => msg.kind === "reply" && msg.from === from && msg.replyTo === replyTo && !isWireAcknowledgement(msg));
		return index < 0 ? null : this.queue.splice(index, 1)[0] ?? null;
	}

	/** Peek at buffered messages WITHOUT draining (for an inbox panel). */
	peek(): WireMessage[] {
		return this.queue.slice();
	}

	/** Stop the listener and kill the child. Safe to call repeatedly. */
	stop(): void {
		this.stopped = true;
		this.status = "stopped";
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.child) {
			try {
				this.child.kill("SIGTERM");
			} catch {
				// already gone
			}
			this.child = null;
		}
	}

	getStatus(): {
		status: ListenerStatus;
		queued: number;
		lastError: string | null;
	} {
		return {
			status: this.status,
			queued: this.queue.length,
			lastError: this.lastError,
		};
	}
}

/**
 * Transport-level acknowledgements carry no content and must never surface as
 * transcript noise. The `status` field is authoritative; when a peer omits it,
 * the whole payload must be one of the recognized ack phrasings (English
 * legacy text or the Turkish reply peers send by default).
 */
const LEGACY_ACK_TEXTS = [
	"received. i'm checking this now.",
	"mesajın alındı ve inbox'a işlendi.",
];

/**
 * Fold to a comparable form. Turkish casing is not solvable with a single
 * locale pass: `İ`/`I`/`ı` fold differently under default and `tr` rules, so an
 * all-caps ack never matches the lowercase literal either way. Strip the
 * Turkish specials to ASCII and lowercase instead.
 */
const TURKISH_ASCII: Record<string, string> = {
	İ: "i",
	I: "i",
	ı: "i",
	Ş: "s",
	ş: "s",
	Ç: "c",
	ç: "c",
	Ğ: "g",
	ğ: "g",
	Ö: "o",
	ö: "o",
	Ü: "u",
	ü: "u",
};

function fold(text: string): string {
	let out = "";
	for (const ch of text.trim()) out += TURKISH_ASCII[ch] ?? ch;
	return out.toLowerCase();
}

export function isWireAcknowledgement(message: WireMessage): boolean {
	if (message.status === "acknowledged") return true;
	if (message.status !== undefined) return false;
	const text = fold(message.text);
	return LEGACY_ACK_TEXTS.some((ack) => fold(ack) === text);
}
