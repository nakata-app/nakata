// Fan-out send: deliver one logical message to EVERY live session of a
// logical peer, each with its own independent durable delivery record and
// ledger entry, correlated under one shared thread.
//
// This is what makes contract §2 ("every active session must see the
// message") and §8 ("broadcast: each recipient independent delivery/ack
// state") actually true for same-machine sessions of the SAME app: the relay
// only pushes to one hex id's first WS connection (verified in the forensic
// pass), and identity was per-process anyway. Sending to a LOGICAL peer id
// instead of a bare hex id resolves every currently-live session registered
// under that name (wire-logical-peer.ts) and sends each of them its own
// signed, durably-outboxed envelope: so N live sessions get N independent
// transport deliveries, N independent ledger rows, and (later) N independent
// claims on the SAME message thread, exactly one of which wins reply
// ownership (wire-message-ledger.ts).
//
// Scope, stated plainly: the logical-peer registry is a local, home-directory
// file (see wire-logical-peer.ts's own comment) populated by THIS repo's TUI
// sessions. A cross-CLI bridge (an external wire bridge script, a Claude
// integration, etc.) would need to call registerLogicalPeerSession() itself
// to participate in fan-out; that integration is out of scope here (those
// bridges live outside this repository) and is called out explicitly in the
// final report as follow-up work, not silently assumed to already work.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { listLiveLogicalPeerSessions } from "./wire-logical-peer.ts";
import { ensureThread, recordMessage, type LedgerMessage } from "./wire-message-ledger.ts";
import { sendDurable, type DurableSendResult } from "./wire-outbox.ts";

export interface FanoutRecipientResult {
	sessionId: string;
	send: DurableSendResult;
}

export interface FanoutResult {
	threadId: string;
	/** Empty when `to` resolved to no live session (logical peer offline, or
	 *  `to` was a bare hex id with no local registry entry, see fallback). */
	recipients: FanoutRecipientResult[];
}

/**
 * Thread-id marker appended to every fanned-out message's TEXT. The Wire wire
 * protocol (Rust relay + AgentMessage) has no thread field, and this pass
 * deliberately does not modify that shared binary (see wire-logical-peer.ts's
 * top comment on scope). Encoding the thread id as a plain-text suffix is
 * backward compatible: a peer/bridge that does not understand the marker
 * just sees a few extra trailing characters; wire-message-ledger consumers
 * that DO understand it (parseThreadMarker below) recover the shared thread
 * so every independently-delivered fan-out recipient can be correlated back
 * to ONE thread/objective without a relay-side change.
 */
const THREAD_MARKER_RE = /\n\n\[\[wire-thread:([a-zA-Z0-9-]+)\]\]$/;

export function appendThreadMarker(text: string, threadId: string): string {
	return `${text}\n\n[[wire-thread:${threadId}]]`;
}

/** Strip and recover the thread marker from a received message's text. Returns
 *  the clean display text and the thread id, or null threadId when the
 *  message carries no marker (e.g. a plain 1:1 send never routed through
 *  fanoutSend/appendThreadMarker). */
export function parseThreadMarker(text: string): { text: string; threadId: string | null } {
	const m = THREAD_MARKER_RE.exec(text);
	if (!m) return { text, threadId: null };
	return { text: text.slice(0, m.index), threadId: m[1]! };
}

export interface FanoutArgs {
	from: string;
	/** A logical peer id (resolved via the local registry) OR a bare hex id
	 *  (used as a single direct recipient when it has no live registry entry,
	 *  this preserves today's point-to-point send behavior unchanged for a
	 *  peer that never registered a logical identity). */
	to: string;
	message: string;
	objective: string;
	msgType?: "ask" | "delegate" | "reply" | "share";
	shareType?: string;
	threadId?: string;
	relay?: string;
	home?: string;
	/** Override the wire binary path (tests only), threaded through to
	 *  sendDurable(); see wire-outbox.ts's own comment on why this exists. */
	wireBin?: string;
	/** Override HOME for the capture subprocess (tests only), threaded
	 *  through to sendDurable(); see wire-outbox.ts's own comment. */
	identityHome?: string;
}

/**
 * Send one logical message to every live session of `to`. If `to` has no
 * live logical-peer registry entries, falls back to treating it as a single
 * direct hex-id recipient (today's existing 1:1 behavior, nothing regresses
 * for a peer that has not opted into the logical-peer registry).
 */
export async function fanoutSend(args: FanoutArgs): Promise<FanoutResult> {
	const home = args.home ?? homedir();
	const threadId = args.threadId ?? randomUUID();
	const live = listLiveLogicalPeerSessions(args.to, home);
	const recipients = live.length > 0 ? live.map((s) => s.sessionId) : [args.to];

	ensureThread(threadId, args.objective, args.from, [args.from, ...recipients], home);

	const taggedMessage = appendThreadMarker(args.message, threadId);
	const results: FanoutRecipientResult[] = [];
	for (const sessionId of recipients) {
		const send = await sendDurable({
			from: args.from,
			to: sessionId,
			message: taggedMessage,
			msgType: args.msgType,
			shareType: args.shareType,
			relay: args.relay,
			home,
			wireBin: args.wireBin,
			identityHome: args.identityHome,
		});
		if (send.id) {
			const now = Date.now();
			const record: LedgerMessage = {
				id: send.id,
				threadId,
				from: args.from,
				to: sessionId,
				kind: args.msgType ?? "ask",
				text: args.message,
				state: send.state === "transport_delivered" ? "transport_delivered" : "queued",
				retryCount: send.attempts,
				lastError: send.error,
				createdAt: now,
				updatedAt: now,
			};
			recordMessage(record, home);
		}
		results.push({ sessionId, send });
	}
	return { threadId, recipients: results };
}
