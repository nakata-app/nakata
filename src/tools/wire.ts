import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveWireBin } from "./wire-bin.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { resolveWireRelay, toHttpRelay } from "./wire-relay-config.ts";
import { isGhostForRelay, isLoopbackRelay } from "./wire-directory.ts";
import { logicalPeerLivenessSnapshot } from "./wire-logical-peer.ts";

export const WIRE_BIN = resolveWireBin();

let activeWireSession: { id: string; relay?: string } | null = null;

/** Keep tool sends and the process listener on the same reply identity. */
export function setActiveWireSession(
	session: { id: string; relay?: string } | null,
): void {
	activeWireSession = session;
}

export function getActiveWireSession(): { id: string; relay?: string } | null {
	return activeWireSession;
}

export function runWire(args: string[]): string {
	return execFileSync(WIRE_BIN, args, {
		encoding: "utf8",
		maxBuffer: 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

const execFileAsync = promisify(execFile);

export async function runWireAsync(args: string[]): Promise<string> {
	const { stdout } = await execFileAsync(WIRE_BIN, args, {
		encoding: "utf8",
		maxBuffer: 1024 * 1024,
	});
	return stdout.trim();
}

export type WirePeer = { id: string; name: string; online: boolean };
let wireDisplayContext: { cwd?: string; name?: string } = {};
let publishedWireName: { id: string; name: string } | undefined;
let publishingWireName = false;
export function configureWireIdentityContext(context: { cwd?: string; name?: string }): void {
 if (context.name && /[\x00-\x1f\x7f]/.test(context.name)) throw new Error("Session names cannot contain control characters");
 wireDisplayContext = { ...wireDisplayContext, ...context };
 publishWireName();
}

function publishWireName(): void {
 const session = activeWireSession;
 if (publishingWireName || !session) return;
 const name = wireIdentityName();
 if (publishedWireName?.id === session.id && publishedWireName.name === name) return;
 publishingWireName = true;
 runWireAsync(["rename", "--id", session.id, "--hostname", name])
  .then(() => registerWireIdentityAsync(session.id, session.relay))
  .then(() => {
   publishedWireName = { id: session.id, name };
  }, () => {})
  .finally(() => {
   publishingWireName = false;
   if (activeWireSession?.id !== session.id || wireIdentityName() !== name) publishWireName();
  });
}


function parseDiscoverOutput(out: string): WirePeer[] {
	const allAgents = process.env.WIRE_DISCOVER_ALL === "1";
	const peers: WirePeer[] = [];
	for (const line of out.split(/\r?\n/)) {
		const sep = line.indexOf(" @ ");
		if (sep === -1) continue;
		// The wire CLI prefixes each row with a presence glyph ("● " / "○ ");
		// keep only the trailing hex id so the glyph cannot hide every peer.
		const id = line.slice(0, sep).replace(/^[^0-9a-f]*/i, "").trim();
		const label = line.slice(sep + 3).trim();
		const status = label.match(/\[(online|offline)\]\s*$/i)?.[1]?.toLowerCase();
		const name = label.replace(/\s*\[(?:online|offline)\]\s*$/i, "").trim();
		if (!/^[0-9a-f]{6,}$/i.test(id)) continue;
		if (allAgents) {
			// Show all agents regardless of online/offline status
			peers.push({ id, name, online: status !== "offline" });
		} else {
			// Default online-only: only include peers with [online] tag or no tag
			// (no tag = assumed online in default mode)
			if (status === "online" || status === undefined) {
				peers.push({ id, name, online: true });
			}
			// Peers with [offline] are excluded from default view
		}
	}
	// Rust adds a fingerprint only to colliding display names. A singleton
	// whose genuine name ends in its own fingerprint must stay unchanged.
	const duplicates = new Map<string, Set<string>>();
	for (const peer of peers) {
	 const suffix = `-${peer.id.slice(0, 8)}`;
	 if (!peer.name.endsWith(suffix)) continue;
	 const base = peer.name.slice(0, -suffix.length);
	 const ids = duplicates.get(base) ?? new Set<string>(); ids.add(peer.id); duplicates.set(base, ids);
	}
	for (const peer of peers) {
	 const suffix = `-${peer.id.slice(0, 8)}`;
	 if (peer.name.endsWith(suffix) && (duplicates.get(peer.name.slice(0, -suffix.length))?.size ?? 0) > 1) peer.name = peer.name.slice(0, -suffix.length);
	}
	return peers;
}

function discoverWirePeers(relay?: string): WirePeer[] {
	// Always resolve through the canonical function, even with no explicit
	// relay: otherwise this call falls through to the wire binary's OWN
	// separate --relay default, which can silently diverge from the relay the
	// rest of this process (listener, presence poller) is actually using.
	const httpRelay = toHttpRelay(resolveWireRelay(relay));
	const args = ["discover", "--relay", httpRelay];
	let out: string;
	try {
		out = runWire(args);
	} catch (err) {
		throw new Error(`could not discover online peers: ${err}`);
	}
	const peers = parseDiscoverOutput(out);
	const ownership = isLoopbackRelay(httpRelay) ? logicalPeerLivenessSnapshot(httpRelay) : undefined;
	return [...new Map(peers.filter((peer) => !isGhostForRelay({ id: peer.id, hostname: peer.name }, httpRelay, ownership)).map((peer) => [peer.id, peer])).values()].sort((a, b) => a.id.localeCompare(b.id));
}

function resolveWirePeerName(
	value: string,
	peers: WirePeer[],
): string {
	const wanted = value.toLowerCase();
	const idsWhere = (match: (name: string) => boolean) => [
		...new Set(peers.filter((peer) => match(peer.name.toLowerCase())).map((peer) => peer.id)),
	];
	const exact = idsWhere((name) => name === wanted);
	const unique = exact.length > 0 ? exact : idsWhere((name) => name.endsWith(`-${wanted}`));
	if (unique.length === 0) {
		const online = peers.filter((peer) => peer.online).map((peer) => `${peer.name} (${peer.id})`);
		throw new Error(`no online peer named "${value}". Online: ${online.join(", ") || "none"}`);
	}
	if (unique.length > 1) {
		throw new Error(
			`name "${value}" is ambiguous, it maps to ${unique.length} ids: ${unique.join(", ")}. Send to one hex id.`,
		);
	}
	return unique[0]!;
}

// Wire identities are hex agent IDs, not human names: `wire send --from` only
// accepts a registered hex id, so a caller cannot just pass "svelka". Rather
// than make the user run `wire init` by hand, resolve the local identity and
// create one on first use. Returns the hex id to use as --from.
//
// `wire whoami` prints "<id> @ <host> ..." for the default identity, or
// "No identities. Run `wire init`." when none exist. `wire init` prints
// "Agent: <id> @ <host>" for the one it creates.
/**
 * The human name this agent registers under. Defaults to "svelka" but can be
 * set per-CLI via SVELKA_WIRE_NAME so several agents on one relay (svelka,
 * claude, ...) get distinct, name-addressable identities instead of a
 * pile of indistinguishable "@ svelka" entries. Sanitized to the id charset.
 */
export function wireIdentityName(): string {
 if (wireDisplayContext.name?.trim()) return wireDisplayContext.name.trim().slice(0, 253);
 const raw = process.env.SVELKA_WIRE_NAME?.trim();
	if (raw) {
		const clean = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
		if (clean) return clean;
	}
	// No explicit name: derive a per-process default that carries the working
	// AREA (the cwd's leaf dir), so a peer's name shows both what it is and
	// where it runs ("nakata-my-project-1234") instead of an opaque
	// "nakata-1234". The pid keeps several sessions in the same dir distinct so
	// name-addressed sends never collapse onto whichever one the relay listed
	// first. Sanitized to the id charset; the dir slug is length-capped.
	// Ghost detection (wire-presence.ts isGhost) accepts both this prefix and
	// the legacy "svelka-" one, so older peers on the relay still get pruned.
	return `nakata-${wireWorkspaceSlug(wireDisplayContext.cwd)}-${process.pid}`;
}

/** Slug of the current working directory's leaf name, for the wire identity.
 *  Sanitized to the id charset and capped so the name stays readable. */
export function wireWorkspaceSlug(cwd: string = process.cwd()): string {
	const leaf = cwd.split(/[/\\]/).filter(Boolean).pop() ?? "";
	const clean = leaf
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24);
	return clean || "root";
}

export function ensureWireIdentity(): string {
	const whoami = runWire(["whoami"]);
	if (!/no identit/i.test(whoami)) {
		const id = whoami.split(/\s/)[0]?.trim();
		if (id && /^[0-9a-f]+$/i.test(id)) return id;
	}
	const init = runWire(["init", "--hostname", wireIdentityName()]);
	const m = init.match(/Agent:\s*([0-9a-f]+)/i);
	if (m) return m[1]!;
	// Fall back to whoami once more in case init printed a different shape.
	const id = runWire(["whoami"]).split(/\s/)[0]?.trim();
	if (id && /^[0-9a-f]+$/i.test(id)) return id;
	throw new Error("could not resolve or create a Wire identity");
}

/**
 * Mint a fresh identity and register it, retrying on a 409 identity-key
 * conflict. Two identities minted close together on one machine can collapse
 * onto the same hex id (the id is time-derived), so the relay 409s the second.
 * Deleting the just-minted key and minting again a moment later yields a
 * different id. Bounded retries so a persistently broken relay still surfaces.
 */
export function mintDistinctRegisteredIdentity(
	relay?: string,
	attempts = 4,
): string {
	let lastErr: unknown;
	for (let i = 0; i < attempts; i++) {
		const fresh = createWireIdentity();
		try {
			registerWireIdentity(fresh, relay);
			return fresh;
		} catch (err) {
			lastErr = err;
			if (!isIdentityConflict(err)) throw err;
			// Conflict: drop this colliding identity and let the next mint derive a
			// new (later) id. A tiny spin advances the time-derived id generator.
			try {
				deleteWireIdentity(fresh);
			} catch {
				/* best-effort cleanup */
			}
			const until = Date.now() + 15;
			while (Date.now() < until) {
				/* brief spin so the next minted id differs */
			}
		}
	}
	throw new Error(
		`could not register a distinct Wire identity after ${attempts} attempts: ${lastErr}`,
	);
}

export async function mintDistinctRegisteredIdentityAsync(
	relay?: string,
	attempts = 4,
): Promise<string> {
	let lastErr: unknown;
	for (let i = 0; i < attempts; i++) {
		const fresh = await createWireIdentityAsync();
		try {
			await registerWireIdentityAsync(fresh, relay);
			return fresh;
		} catch (err) {
			lastErr = err;
			if (!isIdentityConflict(err)) throw err;
			try {
				deleteWireIdentity(fresh);
			} catch {
				/* best-effort cleanup */
			}
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
	}
	throw new Error(
		`could not register a distinct Wire identity after ${attempts} attempts: ${lastErr}`,
	);
}

export function wireSharedIdentityMode(): boolean {
	return /^(1|true|on|yes)$/i.test((process.env.SVELKA_WIRE_SHARED_IDENTITY ?? "").trim());
}

/** Remove a locally-minted identity's key files (best-effort). Used to discard
 *  an identity that collided with an existing registration. */
export function deleteWireIdentity(id: string): void {
	if (!/^[0-9a-f]+$/i.test(id)) return;
	const dir = join(homedir(), ".svelka", "identities");
	for (const ext of ["json", "key", "noise.key"]) {
		try {
			rmSync(join(dir, `${id}.${ext}`));
		} catch {
			/* file may not exist */
		}
	}
}

/** Create a brand-new local identity and return its hex id. */
export function createWireIdentity(hostname = wireIdentityName()): string {
	const init = runWire(["init", "--hostname", hostname]);
	const m = init.match(/Agent:\s*([0-9a-f]+)/i);
	if (m) return m[1]!;
	throw new Error(`could not create a Wire identity: ${init}`);
}

/**
 * Register an identity on the relay so it can send and, crucially, LISTEN:
 * an unregistered id is refused with 401 on the receive socket and peers get
 * "recipient is not registered with a Noise public key". `wire register` uses
 * http(s) relay URLs. Throws (with the relay's message) if registration fails,
 * e.g. when the identity's private key is not on this machine.
 */
export function registerWireIdentity(id: string, relay?: string): void {
	const httpRelay = toHttpRelay(resolveWireRelay(relay));
	runWire(["register", "--id", id, "--relay", httpRelay]);
}

async function registerWireIdentityAsync(id: string, relay?: string): Promise<void> {
	await runWireAsync(["register", "--id", id, "--relay", toHttpRelay(resolveWireRelay(relay))]);
}

async function createWireIdentityAsync(): Promise<string> {
	const init = await runWireAsync(["init", "--hostname", wireIdentityName()]);
	const m = init.match(/Agent:\s*([0-9a-f]+)/i);
	if (m) return m[1]!;
	throw new Error(`could not create a Wire identity: ${init}`);
}

/** True when a register error is a persistent-identity-key conflict (409): two
 *  locally-minted identities collapsed onto the same hex id, so the relay
 *  rejects the second. The fix is to mint another identity and retry, not to
 *  fail the whole listen/send. */
export function isIdentityConflict(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /409|identity key conflict|already registered/i.test(msg);
}

/**
 * Resolve an identity that is registered on `relay` and usable for LISTEN. If
 * the current default identity cannot be registered here (e.g. it was created
 * on another machine, so its private key is missing and registration is
 * refused), fall back to creating a fresh local identity and registering that.
 * Returns the hex id that is ready to listen.
 */
export function ensureRegisteredWireIdentity(
	relay?: string,
	opts?: { preferFresh?: boolean },
): string {
	// preferFresh: mint a brand-new per-caller identity instead of reusing the
	// machine's shared `whoami` identity. Needed for LISTEN: the machine has one
	// default identity, so every svelka session that listened on it shared the
	// same id, and a peer's message went to whichever process the relay picked
	// (usually the last one to connect, i.e. the newest session) rather than the
	// intended one. A fresh per-process identity makes each session a distinct,
	// individually-addressable peer. SVELKA_WIRE_SHARED_IDENTITY=1 opts back into
	// the old shared-identity behaviour.
	if (opts?.preferFresh && !wireSharedIdentityMode()) {
		return mintDistinctRegisteredIdentity(relay);
	}
	const id = ensureWireIdentity();
	try {
		registerWireIdentity(id, relay);
		return id;
	} catch {
		// Existing identity is not registrable here (missing key, or a 409
		// conflict); mint a fresh, distinct one with conflict-retry.
		return mintDistinctRegisteredIdentity(relay);
	}
}

export function wirePeerNameAsync(id: string, relay?: string): Promise<string | undefined> {
	const lookup = runWireAsync(["discover", "--relay", toHttpRelay(resolveWireRelay(relay))]).then(
		(out) => parseDiscoverOutput(out).find((peer) => peer.id.toLowerCase() === id.toLowerCase())?.name,
		() => undefined,
	);
	const timeout = new Promise<undefined>((resolve) => {
		setTimeout(() => resolve(undefined), 2_000).unref?.();
	});
	return Promise.race([lookup, timeout]);
}

/**
 * Resolve a human name OR a hex id to the hex id `wire send --to` needs.
 *
 * A bare hex id (`^[0-9a-f]{6,}$`) is used verbatim. Anything else is treated
 * as a human name and resolved against the relay's registered identities
 * (`wire discover`, lines shaped `"<hexid> @ <name>"`). Resolution is
 * deliberately strict: zero matches throws, and MORE THAN ONE match throws
 * with the ambiguous ids listed, rather than silently picking the first. A
 * wrong autonomous send is worse than a failed one, so ambiguity is surfaced,
 * never guessed. Case-insensitive on the name.
 */
export function resolveWireTarget(nameOrId: string, relay?: string): string {
	const value = nameOrId.trim();
	if (/^[0-9a-f]{6,}$/i.test(value)) return value;
	return resolveWirePeerName(value, discoverWirePeers(relay));
}

/** Resolve a destination only if it is present in the relay's live directory. */
export function resolveOnlineWireTarget(nameOrId: string, relay?: string): string {
	const value = nameOrId.trim();
	const peers = discoverWirePeers(relay).filter((peer) => peer.online);
	if (/^[0-9a-f]{6,}$/i.test(value)) {
		if (peers.some((peer) => peer.id.toLowerCase() === value.toLowerCase())) {
			return value;
		}
		throw new Error(`peer ${value} is not online; no approval was obtained`);
	}
	return resolveWirePeerName(value, peers);
}

/**
 * Resolution result for `resolveWireTargetWithPresence`: a peer id plus
 * whether a live listener is currently registered for it. `known` is true
 * only for ids the relay directory actually listed; a never-seen hex id
 * resolves as known=false and callers decide whether queueing is allowed.
 */
export type WireTargetResolution = { id: string; online: boolean; known: boolean };

/**
 * Resolve a destination KNOWN to the relay directory, online or not.
 * Unlike `resolveOnlineWireTarget`, an offline-but-registered peer resolves
 * successfully with `online: false`, letting the caller journal the message in
 * the durable outbox; the listener-side `resumeUnresolvedOutbox()` drain then
 * delivers it when the peer's listener comes back. A hex id the directory
 * has never listed also resolves (online=false, known=false): short-lived
 * peers (one-shot Codex runs) vanish from discover between runs yet their
 * hex ids remain valid reply targets. Human names still resolve strictly
 * against all listed peers (online and offline); unknown names keep throwing.
 */
export function resolveWireTargetWithPresence(nameOrId: string, relay?: string): WireTargetResolution {
	const value = nameOrId.trim();
	const peers = discoverWirePeers(relay);
	if (/^[0-9a-f]{6,}$/i.test(value)) {
		const match = peers.find((peer) => peer.id.toLowerCase() === value.toLowerCase());
		if (match) return { id: match.id, online: match.online, known: true };
		return { id: value, online: false, known: false };
	}
	const id = resolveWirePeerName(value, peers);
	const match = peers.find((peer) => peer.id === id);
	return { id, online: match?.online ?? false, known: true };
}

export const wireSendTool: Tool = {
	name: "WireSend",
	description:
		"Send a message to another agent on the wire relay. " +
		"Use this to ask a peer agent a question, delegate a task, share an artifact, " +
		"or reply to one. Set msgType to 'delegate' to hand off a task, 'share' to " +
		"share an artifact/fact/decision/preference (set shareType accordingly), " +
		"or 'reply' when answering a peer's message; default is 'ask'. 'to' accepts " +
		"a peer's name as wire_discover lists it (e.g. 'claude-host-bd') or its hex id. " +
		"Your own identity is created automatically on first use, so 'from' is optional. " +
		"Sending does not wait for anything: do not wait for or announce a confirmation. " +
		"If the peer answers, the answer arrives later as its own message in this session.",
	inputSchema: {
		type: "object",
		properties: {
			to: {
				type: "string",
				description: "Destination agent: a peer's human name (e.g. 'reviewer') or a registered Wire hex id",
			},
			message: {
				type: "string",
				description: "Message content to send",
			},
			replyTo: { type: "string", description: "Wire message ID of the request being answered; required for replies." },
			from: {
				type: "string",
				description:
					"Optional sender identity (a registered Wire hex id). " +
					"Omit to use this agent's own identity, created on first use.",
			},
			msgType: {
				type: "string",
				enum: ["ask", "delegate", "reply", "share"],
				description:
					"Message kind: 'ask' (default) to ask a question, 'delegate' to " +
					"hand off a task, 'reply' to answer a peer's message, or 'share' " +
					"to share an artifact/fact/decision/preference.",
			},
			shareType: {
				type: "string",
				enum: ["artifact", "fact", "decision", "preference"],
				description:
					"Ontology share class. Required when msgType is 'share'. " +
					"'artifact' for a saved artifact, 'fact' for a fact, " +
					"'decision' for a decision, 'preference' for a preference.",
			},
		},
		required: ["to", "message"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const to = typeof input.to === "string" ? input.to.trim() : "";
		const message =
			typeof input.message === "string" ? input.message.trim() : "";
		const fromArg = typeof input.from === "string" ? input.from.trim() : "";
		const msgType =
			typeof input.msgType === "string" ? input.msgType.trim() : "ask";

		if (!to) return { content: "to is required", isError: true };
		if (!message) return { content: "message is required", isError: true };
		if (!["ask", "delegate", "reply", "share"].includes(msgType)) {
			return {
				content: "msgType must be one of: ask, delegate, reply, share",
				isError: true,
			};
		}
		const shareType =
			typeof input.shareType === "string" ? input.shareType.trim() : "";
		if (msgType === "share" && !shareType) {
			return {
				content: "shareType is required when msgType is 'share'",
				isError: true,
			};
		}
		if (
			shareType &&
			!["artifact", "fact", "decision", "preference"].includes(shareType)
		) {
			return {
				content:
					"shareType must be one of: artifact, fact, decision, preference",
				isError: true,
			};
		}
		const validAgentId = (value: string) =>
			value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value);
		if (to.length > 253 || /[\x00-\x1f\x7f]/.test(to)) {
			return { content: "invalid destination identity", isError: true };
		}
		if (fromArg && !validAgentId(fromArg)) {
			return { content: "invalid sender identity", isError: true };
		}

		if (!existsSync(WIRE_BIN)) {
			return {
				content: `Wire binary not found at ${WIRE_BIN}. Set SVELKA_WIRE_BIN to the Wire binary path.`,
				isError: true,
			};
		}

		try {
			// Autonomous send MUST use a REGISTERED identity: ensureWireIdentity()
			// returns the default `whoami` id, which may have been minted on another
			// machine (its private key is absent here) and so the relay rejects its
			// signature with 401 "invalid sender signature" — the agent then cannot
			// message peers at all. ensureRegisteredWireIdentity() registers that id
			// or, if it is unregistrable here, mints+registers a fresh local one, so
			// the sender is always signable on this relay. Verified live: unregistered
			// thinkpad.local id → 401; fresh registered id → {"status":"accepted"}.
			const active = getActiveWireSession();
			const relay = active?.relay;
			const from = fromArg || active?.id || ensureRegisteredWireIdentity(relay);
			// `to` may be a human name; resolve it to the hex id `wire send` needs.
			// A bare hex id passes through unchanged. Ambiguous/unknown names throw.
			//
			// Offline-peer queueing (wire-offline-inbox): resolve WITH presence so a
			// known offline peer resolves instead of throwing. `sendDurable` journals
			// the signed envelope in the durable outbox; when the target listener is
			// offline the POST fails retryably and the record stays `queued`. Every
			// startWireListener() bootstrap on this host drains OUR outbox via
			// resumeUnresolvedOutbox(), so the message replays as soon as the offline
			// peer's listener is back. Unknown human names still throw BEFORE any
			// journal is written; a bare hex id the directory has never listed is
			// queued as the sender's explicit choice (short-lived peers vanish from
			// discover between runs yet their ids stay valid reply targets).
			const presence = resolveWireTargetWithPresence(to, relay);
			const toId = presence.id;
			const replyTo = typeof input.replyTo === "string" ? input.replyTo.trim() : undefined;
			if (msgType === "reply" && !replyTo) return { content: "replyTo is required for replies", isError: true };
			const { sendDurable } = await import("./wire-outbox.ts");
			const sent = await sendDurable({ from, to: toId, message, msgType: msgType as "ask" | "delegate" | "reply" | "share", shareType, replyTo, relay, wireBin: WIRE_BIN });
			if (sent.state === "rejected" || sent.state === "terminal_failure") {
				return { content: `WireSend ${sent.state}: ${sent.error ?? "not delivered"}`, isError: true };
			}
			if (sent.state === "queued") {
				// Offline peer: envelope is journaled in the durable outbox and will
				// be replayed by the next startWireListener() drain once the target's
				// listener is back online. Not an error — the reply contract holds.
				return {
					content:
						`Message ${sent.id} queued for offline peer (${msgType}): ${from} → ${toId}\n` +
						`  content: ${message}\n` +
						`  state: journaled in durable outbox; delivered when the peer's listener returns`,
				};
			}
			const out = `Message ${sent.id}`;
			const label = toId === to ? to : `${to} (${toId})`;
			return {
				content:
					(out ? `${out}\n` : "") +
					`Message sent (${msgType}): ${from} → ${label}\n` +
					`  content: ${message}`,
			};
		} catch (err) {
			return {
				content: `WireSend failed: ${err}`,
				isError: true,
			};
		}
	},
};

export function formatLiveWirePeers(relay?: string): string {
 const peers = discoverWirePeers(relay).filter((peer) => peer.online && peer.id !== activeWireSession?.id);
 return peers.length ? peers.map((peer) => `● ${peer.id} @ ${peer.name} [online]`).join("\n") : "No live peers.";
}
