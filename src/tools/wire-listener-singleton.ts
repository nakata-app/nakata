import { WireListener, formatWireMessage, type WireMessage } from "./wire-listener.ts";
import { evaluateAgentHandoff, type HandoffReason } from "./rsi-reply-handoff-gate.ts";
import {
	ensureRegisteredWireIdentity,
	mintDistinctRegisteredIdentityAsync,
	registerWireIdentity,
	setActiveWireSession,
	wireSharedIdentityMode,
} from "./wire.ts";
import { resolveWireRelay } from "./wire-relay-config.ts";
import {
	defaultLogicalPeerId,
	primeOwnProcessStart,
	registerLogicalPeerSession,
	unregisterLogicalPeerSession,
} from "./wire-logical-peer.ts";
import {
	claimReplyOwnership,
	ensureMessage,
	ensureThread,
	advanceOwnedMessage,
	DEFAULT_LEASE_MS,
	readMessage,
	findOwnedRequest,
	TERMINAL_STATES,
} from "./wire-message-ledger.ts";
import { parseThreadMarker } from "./wire-fanout.ts";
import { resumeUnresolvedOutbox } from "./wire-outbox.ts";

/**
 * Process-wide singleton for the push-mode Wire listener. The TUI drains it at
 * each turn boundary and `/wire listen on|off|status` controls it. Kept as a
 * module singleton (rather than React state) so the background `wire listen`
 * child survives re-renders and so headless callers can share it.
 */
let listener: WireListener | null = null;
const replySubscribers = new Set<(message: WireMessage) => void>();
function publishReplyToWaiters(message: WireMessage): void {
 for (const receive of replySubscribers) receive(message);
}
/** Test-only seam: exercises the same live subscriber path as the real Wire listener. */
export function __publishWireInboundForTest(message: WireMessage): void {
 publishReplyToWaiters(message);
}

let autoListenPaused = false;
export function shouldAutoListenWire(): boolean { return !autoListenPaused; }
let lastStartError: string | null = null;
let exitGuardInstalled = false;
let wakeHandler: ((msg: WireMessage) => void) | null = null;
let inboundHandler: ((msg: WireMessage) => void) | null = null;
let processAgentId: string | null = null;
let processAgentRelay: string | undefined;
const ownedClaims = new Set<string>();
let leaseTimer: ReturnType<typeof setInterval> | undefined;
let outboxDrainTimer: ReturnType<typeof setInterval> | undefined;
let outboxDrainInFlight = false;
/**
 * Auto-reply target for a triggering ask/delegate message.
 * `to` is the peer to answer (its id); `correlationId` is the id of the exact
 * request being answered, carried into `reply_to` so a peer with several
 * concurrent pending requests resolves this reply to the right one. Peer
 * identity (`to`) and request identity (`correlationId`) are kept separate.
 */
export interface WireReplyTarget {
	to: string;
	correlationId?: string;
}
let pendingWireReplyTargets: WireReplyTarget[] = [];

/** A Wire sender is an execution authority only when explicitly allowlisted. */
export function isWireSenderAllowed(
	sender: string,
	allowlist = process.env.SVELKA_WIRE_ALLOWED_SENDERS,
): boolean {
	const allowed = new Set(
		(allowlist ?? "")
			.split(",")
			.map((id) => id.trim())
			.filter(Boolean),
	);
	return allowed.has(sender);
}
/**
 * True when the relay URL points at this machine (loopback host). Peers seen
 * through a loopback relay are local processes of the same user, so trusting
 * them needs no per-id allowlist.
 */
export function isLoopbackRelay(relay: string | undefined): boolean {
	const raw = resolveWireRelay(relay);
	try {
		// ws(s):// is not parseable by URL on older runtimes; normalize to http.
		const host = new URL(raw.replace(/^ws/i, "http")).hostname
			.replace(/^\[/, "")
			.replace(/\]$/, "");
		return host === "127.0.0.1" || host === "localhost" || host === "::1";
	} catch {
		return false;
	}
}

/**
 * Full admission decision for an inbound message.
 *
 * An explicit SVELKA_WIRE_ALLOWED_SENDERS list always wins (membership OR the
 * list exists and omits the sender -> decided). With NO list configured,
 * senders on a loopback relay are accepted (same-user local mesh, the default
 * single-machine setup); remote relays stay deny-all so an open network relay
 * cannot inject autonomous model turns.
 */
export function isWireMessageAccepted(
	from: string,
	relay: string | undefined,
	allowlist = process.env.SVELKA_WIRE_ALLOWED_SENDERS,
): boolean {
	const configured = allowlist?.trim();
	if (configured) return isWireSenderAllowed(from, configured);
	return isLoopbackRelay(relay);
}

/**
 * Store the source of an incoming ask/delegate message as the auto-reply
 * target. Each distinct request is retained in a bounded FIFO queue so a busy
 * turn cannot overwrite another peer's correlated reply.
 */
export function setPendingWireReplyTo(
	target: string | WireReplyTarget | null,
): void {
	if (target === null) {
		clearPendingWireReplyTargets();
		return;
	}
	const normalized = typeof target === "string" ? { to: target } : target;
	const duplicate = pendingWireReplyTargets.some(
		(existing) =>
			existing.to === normalized.to &&
			existing.correlationId === normalized.correlationId,
	);
	if (duplicate) return;
	pendingWireReplyTargets.push(normalized);
}

/**
 * Take and clear the auto-reply targets accumulated during the current turn.
 */
export function takeWireReplyTargets(): WireReplyTarget[] {
	const targets = pendingWireReplyTargets;
	pendingWireReplyTargets = [];
	return targets;
}

/** Drop pending targets when a turn aborts or fails. */
export function clearPendingWireReplyTargets(): void {
	if (processAgentId) {
		for (const target of pendingWireReplyTargets) {
			if (!target.correlationId) continue;
			const record = findOwnedRequest(target.correlationId, processAgentId);
			if (record) advanceOwnedMessage(record.id, processAgentId, "cancelled");
		}
	}
	pendingWireReplyTargets = [];
}

/**
 * Build the exact `wire` CLI argv that the turn-end auto-reply sends. Pure and
 * shared so the production run-turn path and correlation tests exercise the
 * SAME serialization (not a copy): the correlationId is threaded into
 * `--reply-to` so the origin resolves this reply to the exact request. Returns
 * null when there is no reply to send (no target, empty answer, or no active
 * sender identity).
 */
export function buildWireReplyArgs(
	target: WireReplyTarget | null,
	replyText: string,
	session: { id?: string; relay?: string } | null,
): string[] | null {
	if (!target) return null;
	const trimmed = replyText.trim();
	if (!trimmed) return null;
	const from = session?.id;
	if (!from) return null;
	const args = [
		"send",
		"--from",
		from,
		"--to",
		target.to,
		"--msg-type",
		"reply",
		"--message",
		trimmed,
	];
	if (target.correlationId) args.push("--reply-to", target.correlationId);
	if (session?.relay) args.push("--relay", session.relay);
	return args;
}

/**
 * Register the idle-wake handler (the TUI sets this on mount). Fired only for
 * ask/delegate messages so an idle session can start a turn. Kept in the
 * singleton so the handler survives across listener restarts. Pass null to
 * detach. Never throws to the listener: a handler error must not kill the
 * background child, so calls are wrapped.
 */
export function setWireWakeHandler(
	fn: ((msg: WireMessage) => void) | null,
): void {
	wakeHandler = fn;
}

/**
 * Register the live-arrival sink (the TUI sets this on mount). Fired for EVERY
 * accepted message the instant it lands, so the UI can show it on screen
 * without waiting for a turn boundary. Kept in the singleton so the sink
 * survives across listener restarts. Pass null to detach. Never throws to the
 * listener: a handler error must not kill the background child.
 */
export function setWireInboundHandler(
	fn: ((msg: WireMessage) => void) | null,
): void {
	inboundHandler = fn;
}

/**
 * Kill the background `wire listen` child on process teardown. Do not install
 * SIGINT/SIGTERM handlers here: merely observing those signals overrides
 * Node's default termination and can leave the parent TUI alive. The owning
 * CLI handles graceful signals; its process.exit path triggers this guard.
 */
function installExitGuard(): void {
	if (exitGuardInstalled) return;
	exitGuardInstalled = true;
	const kill = () => {
		if (listener) listener.stop();
	};
	process.once("exit", kill);
}

/** True when push mode is active (a listener is running). */
export function isWireListening(): boolean {
	return listener !== null && listener.getStatus().status !== "stopped";
}

/**
 * Claim reply ownership for an inbound ask/delegate. Returns whether THIS
 * session should proceed to wake/respond (true = won the claim or the message
 * carries no thread marker and is being handled by the only session that ever
 * saw it; false = another live session already owns the reply, so this
 * session must not also autonomously answer). No automatic reply is sent:
 * the sender only hears back when the model actually answers.
 *
 * Ownership failures throw so the listener surfaces the error and prevents
 * unowned execution. The inbound display remains available for diagnosis.
 */
export function tryClaimReply(m: WireMessage, ownSession: string, opts?: { home?: string }): boolean {
	try {
		const { text, threadId } = parseThreadMarker(m.text);
		// Correlation key: the shared thread id for a fan-out message, else this
		// message's own id (a 1:1 ask has no thread, so it is its own "thread of
		// one", no other session can be racing to claim it anyway).
		const claimKey = threadId ?? m.id ?? `${m.from}:${m.text}`;
		ensureThread(threadId ?? claimKey, text, m.from, [m.from, ownSession], opts?.home);
		ensureMessage(
			{ id: claimKey, threadId: threadId ?? claimKey, from: m.from, to: ownSession, kind: m.kind, text },
			opts?.home,
		);
		const result = claimReplyOwnership(claimKey, ownSession, process.pid, opts?.home, DEFAULT_LEASE_MS, m.id);
		if (!result.claimed) return false;
		advanceOwnedMessage(claimKey, ownSession, "agent_acknowledged", opts?.home);
		if (!opts?.home) ownedClaims.add(claimKey);
		return true;
	} catch (error) {
		throw new Error(`Wire reply ownership failed: ${String(error)}`);
	}
}

let preparingIdentity: Promise<void> | null = null;

export function isWireIdentityPrepared(): boolean {
	return processAgentId !== null || wireSharedIdentityMode();
}

export function prepareWireIdentity(relay?: string): Promise<void> {
	if (isWireIdentityPrepared()) return Promise.resolve();
	const resolvedRelay = resolveWireRelay(relay);
	preparingIdentity ??= Promise.all([mintDistinctRegisteredIdentityAsync(resolvedRelay), primeOwnProcessStart()])
		.then(([agent]) => {
			if (processAgentId) return;
			processAgentId = agent;
			processAgentRelay = resolvedRelay;
		})
		.finally(() => {
			preparingIdentity = null;
		});
	return preparingIdentity;
}

/**
 * Start push mode. Resolves (or creates) this agent's Wire identity, spawns a
 * background `wire listen`, and buffers inbound messages. Idempotent. Returns
 * the identity being listened on, or throws if the identity cannot be resolved.
 */
export function startWireListener(relay?: string): string {
 autoListenPaused = false;
	// Resolve through the ONE canonical relay function even when the caller
	// passes nothing. Before this, entry.ts called startWireListener() with no
	// argument at all, so the presence poller's WIRE_RELAY/SVELKA_WIRE_RELAY
	// setting never reached the listener; it always silently fell back to this
	// module's own DEFAULT_WIRE_RELAY constant regardless of env. Now both
	// paths resolve identically because both go through resolveWireRelay().
	const resolvedRelay = resolveWireRelay(relay);
	if (listener && processAgentRelay !== resolvedRelay) {
  if (listener.peek().length > 0) throw new Error("Drain pending Wire messages before switching relays");
  stopWireListener();
  autoListenPaused = false;
  listener = null;
 }
 if (listener && listener.getStatus().status !== "stopped") {
  return listenerAgentId ?? "";
 }
	installExitGuard();
	// Listening requires a relay-registered identity: the relay refuses the
	// receive socket (401) for an unregistered id, and peers cannot encrypt to
	// it. Register (or mint+register) before spawning the listener.
	// One fresh identity per PROCESS keeps concurrent Svelka sessions separately
	// addressable without minting another durable key on every listen off/on cycle.
	// Re-register the cached identity if this process switches relays.
	let agent = processAgentId;
	if (!agent) {
		agent = ensureRegisteredWireIdentity(resolvedRelay, { preferFresh: true });
		processAgentId = agent;
		processAgentRelay = resolvedRelay;
	} else if (resolvedRelay !== processAgentRelay) {
		registerWireIdentity(agent, resolvedRelay);
		processAgentRelay = resolvedRelay;
	}
	listenerAgentId = agent;
	setActiveWireSession({ id: agent, relay: resolvedRelay });
	lastStartError = null;
	listener = listener ?? new WireListener({
		directPush: true,
		agent,
		relay: resolvedRelay,
		accept: (message) => {
			// Transport registration authenticates a peer; it does not authorize it
			// to inject an autonomous model turn. Explicit allowlist wins; without
			// one, the default loopback relay trusts this user's local peers while
			// remote relays stay deny-all.
			return isWireMessageAccepted(message.from, resolvedRelay);
		},
		onError: (m) => {
			lastStartError = m;
		},
		claimRequest: (m) => tryClaimReply(m, agent),
		onWake: (m) => {
			try {
				wakeHandler?.(m);
			} catch {
				/* a wake-handler crash must never kill the listener child */
			}
		},
		onInbound: (m) => {
			publishReplyToWaiters(m);
			if (m.kind === "ask" || m.kind === "delegate") {
				const key = parseThreadMarker(m.text).threadId ?? m.id;
				if (key && readMessage(key)) advanceOwnedMessage(key, agent, "working");
				setPendingWireReplyTo({ to: m.from, correlationId: m.id });
				attachHandler?.(["WireSend"]);
			}
			try {
				inboundHandler?.(m);
			} catch {
				/* a UI sink crash must never kill the listener child */
			}
		},
	});
	listener.start();
	leaseTimer = setInterval(() => {
		for (const key of ownedClaims) {
			try {
				const record = readMessage(key);
				if (!record || record.replyOwnerSession !== agent || TERMINAL_STATES.has(record.state)) { ownedClaims.delete(key); continue; }
				claimReplyOwnership(key, agent, process.pid);
			} catch (error) { lastStartError = `Wire lease: ${String(error)}`; }
		}
	}, 60_000);
	leaseTimer.unref();
	// Cross-session/cross-CLI logical identity (contract §7): register THIS
	// process's fresh per-process session id under a STABLE logical peer name
	// so wire-fanout.ts can find every live session of "the same intended
	// agent" without the per-process hex id churn defeating fan-out delivery.
	try {
		registerLogicalPeerSession(defaultLogicalPeerId(), agent, resolvedRelay, { pid: process.pid });
	} catch {
		/* best-effort: fan-out degrades to direct-hex-id delivery, never blocks listen */
	}
	// Restart recovery (contract §14): replay anything left unresolved in the
	// durable outbox from a prior crash/kill of this same identity/home. A
	// background, best-effort resume: never blocks listener startup on network
	// I/O, and a failure here must not prevent listening.
	void resumeUnresolvedOutbox().catch(() => {
		/* best-effort: a stuck record stays queued and is retried on the next start */
	});
	// Periodic drain (offline-peer inbox): a record queued for an OFFLINE peer
	// only clears when that peer's listener returns, which can happen long after
	// this listener started. Retry the unresolved queue on an interval so a
	// returning peer gets its messages without anyone restarting the listener.
	// Skips work while a drain is already in flight; best-effort in background.
	if (!outboxDrainTimer) {
		outboxDrainTimer = setInterval(() => {
			if (outboxDrainInFlight) return;
			outboxDrainInFlight = true;
			resumeUnresolvedOutbox()
					.catch(() => {
						/* best-effort: retried on the next interval tick */
					})
					.finally(() => {
						outboxDrainInFlight = false;
					});
		}, 60_000);
		outboxDrainTimer.unref();
	}
	return agent;
}

let listenerAgentId: string | null = null;

/** Stop push mode and kill the background child. Idempotent. */
export function stopWireListener(): void {
 autoListenPaused = true;
	if (leaseTimer) clearInterval(leaseTimer);
	leaseTimer = undefined;
	if (outboxDrainTimer) clearInterval(outboxDrainTimer);
	outboxDrainTimer = undefined;
	outboxDrainInFlight = false;

	if (listener) {
		listener.stop();
		// Retain accepted messages for restart/inbox; transport alone is stopped.
	}
	if (listenerAgentId) {
		try {
			unregisterLogicalPeerSession(defaultLogicalPeerId(), listenerAgentId);
		} catch {
			/* best-effort cleanup */
		}
	}
	// Pending reply targets remain tied to accepted work across listen off/on.
	listenerAgentId = null;
	setActiveWireSession(null);
}

/**
 * Drain buffered inbound messages as fold-in steering strings. Safe to call
 * when push mode is off (returns []). This is what the agent loop consumes at
 * a turn boundary; no tokens are spent unless a turn is already running.
 */
let attachHandler: ((names: string[]) => void) | undefined;

/**
 * Register the tool-attach hook (the entrypoint sets this next to
 * ctx.attachVisibleTools). When an inbound ask/delegate is folded into a turn,
 * WireSend is attached to the active tool set so the "answer with ONE call"
 * hint holds under tiered tools instead of costing a ToolSearch round trip.
 */
export function setWireAttachHandler(fn: ((names: string[]) => void) | undefined): void {
	attachHandler = fn;
}

/** Test seam: install a listener without opening the relay connection. */
export function __setWireListenerForTest(l: WireListener | null): void {
	listener = l;
}

export function drainWireStrings(): string[] {
	if (!listener) return [];
	const messages: WireMessage[] = [];
	while (listener.hasPendingRequest()) {
		const message = takeNextWireRequest();
		if (!message) continue;
		setPendingWireReplyTo({ to: message.from, correlationId: message.id });
		messages.push(message);
	}
	const drained = [...messages, ...listener.drainPassive()];
	if (drained.some((m) => m.kind === "ask" || m.kind === "delegate")) attachHandler?.(["WireSend"]);
	return drained.map((message) =>
		formatWireMessage(message) + ((message.kind === "ask" || message.kind === "delegate") && message.id
			// Action-shaped hint: without it the model tends to explore the other
			// wire tools (WireInbox, ...) before answering a plain ask.
			? `\nAnswer with ONE call: WireSend ${JSON.stringify({ to: message.from, msgType: "reply", replyTo: message.id, message: "<your answer>" })}` +
				`\nNo other wire tool is needed for this message.` : ""));
}

/** Consume one owned request for its own autonomous turn. */
export function takeNextWireRequest(): WireMessage | null {
	const message = listener?.takeNextRequest() ?? null;
	if (!message || !processAgentId) return message;
	const key = parseThreadMarker(message.text).threadId ?? message.id ?? `${message.from}:${message.text}`;
	// Synthetic queue entries (tests, simulated asks) have no ledger record;
	// claiming would throw "unknown message" and lose the request.
	if (!readMessage(key)) return message;
	if (!claimReplyOwnership(key, processAgentId, process.pid).claimed) return null;
	advanceOwnedMessage(key, processAgentId, "working");
	return message;
}

export function hasPendingWireRequest(): boolean {
	return listener?.hasPendingRequest() ?? false;
}

/** Inbox reads preserve pending ask/delegate execution. */
export function drainWireMessages(limit?: number): WireMessage[] {
	return listener?.drainPassive(limit) ?? [];
}

/** A correlated waiter consumes only a substantive reply, never the acknowledgement. */
export function takeWireReply(from: string, replyTo: string): WireMessage | null {
	return listener?.takeReply(from, replyTo) ?? null;
}
/** Human-readable status for `/wire listen status`. */
export function wireListenerStatus(): {
	on: boolean;
	agent: string | null;
	status: string;
	queued: number;
	lastError: string | null;
} {
	if (!listener) {
		return { on: false, agent: null, status: "stopped", queued: 0, lastError: lastStartError };
	}
	const s = listener.getStatus();
	return {
		on: s.status !== "stopped",
		agent: listenerAgentId,
		status: s.status,
		queued: s.queued,
		lastError: s.status === "listening" ? s.lastError : s.lastError ?? lastStartError,
	};
}

/** Fail-closed outcome for a correlated RSI reply. No reply bodies are logged. */
export type WireReplyFailure = "rejected" | "timeout";
export type WireReplyFailureListener = (
 reason: WireReplyFailure,
 rejectionCodes?: readonly HandoffReason[],
) => void;

/** Resolve a correlated answer from live arrival events; never poll an inbox. */
/** Opt-in, fail-closed RSI reply verification. Other Wire callers are unchanged. */
export function waitRsiWireReply(
 from: string, replyTo: string, timeoutMs: number,
 onFailure?: WireReplyFailureListener,
): Promise<WireMessage | null> {
 return waitWireReply(from, replyTo, timeoutMs, { rsiHandoff: true, onFailure });
}

export function waitWireReply(
 from: string, replyTo: string, timeoutMs: number,
 options?: { rsiHandoff?: boolean; onFailure?: WireReplyFailureListener },
): Promise<WireMessage | null> {
 // Only RSI callers inspect content. Other Wire consumers remain permissive.
 const assess = (message: WireMessage): { valid: boolean; reasons?: readonly HandoffReason[] } => {
  if (!options?.rsiHandoff) return { valid: true };
  const verdict = evaluateAgentHandoff(message.text);
  return { valid: verdict.safeToHandOff, reasons: verdict.reasons };
 };
 const notify = (failure: WireReplyFailure, codes?: readonly HandoffReason[]) => {
  // Diagnostic callbacks must never prevent a correlated waiter from settling.
  try { options?.onFailure?.(failure, codes); } catch { /* observational only */ }
 };
 const existing = takeWireReply(from, replyTo);
 if (existing) {
  const result = assess(existing);
  if (!result.valid) notify("rejected", result.reasons);
  return Promise.resolve(result.valid ? existing : null);
 }
 if (timeoutMs <= 0) {
  notify("timeout");
  return Promise.resolve(null);
 }
 return new Promise((resolve) => {
  const finish = (message: WireMessage | null, failure?: WireReplyFailure, codes?: readonly HandoffReason[]) => {
   clearTimeout(timer);
   replySubscribers.delete(receive);
   if (failure) notify(failure, codes);
   resolve(message);
  };
  const receive = (message: WireMessage) => {
   if (message.kind !== "reply" || message.from !== from || message.replyTo !== replyTo || message.status === "acknowledged") return;
   takeWireReply(from, replyTo);
   const result = assess(message);
   finish(result.valid ? message : null, result.valid ? undefined : "rejected", result.reasons);
  };
  const timer = setTimeout(() => finish(null, "timeout"), timeoutMs);
  replySubscribers.add(receive);
 });
}
