// External ChatGPT peer-channel and peer-activity poller wiring extracted from
// src/tui2/entry.ts. Projects peer presence, disconnects, replies, and live
// activity events into the shared TUI TurnState.

import type { TurnState } from "../interactive-core/turn-state.ts";
import { createPeerActivityPoller } from "../peer-activity/bus.ts";
import {
	createPeerChannelPoller,
	type PeerChannelPeer,
} from "../peer-mcp/channel.ts";
import { peerActivityToTurnEvents } from "./peer-activity.ts";

export interface TuiPeerPollersDeps {
	cwd: string;
	channelHome?: string;
	activityHome?: string;
	setPeerChannels: (peers: PeerChannelPeer[]) => void;
	getPeerTarget: () => PeerChannelPeer | null;
	setPeerTarget: (peer: PeerChannelPeer | null) => void;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
}

/**
 * Create the paired peer-channel + peer-activity pollers bound to TurnState.
 * Call `start()` only after `requestRender` exists so synchronous initial
 * snapshots never hit TDZ during boot.
 */
export function createTuiPeerPollers(deps: TuiPeerPollersDeps) {
	const handlePeers = (peers: PeerChannelPeer[]): void => {
		deps.setPeerChannels(peers);
		const currentTarget = deps.getPeerTarget();
		if (currentTarget) {
			const refreshed = peers.find((peer) => peer.peerId === currentTarget.peerId);
			if (refreshed) {
				deps.setPeerTarget(refreshed);
			} else {
				const actor = currentTarget.actor;
				deps.setPeerTarget(null);
				deps.turnState.apply({
					type: "system",
					content: `${actor} disconnected; composer target returned to local Nakata.`,
					isError: false,
				});
			}
		}
		deps.requestRender();
	};

	const handleReply = (reply: {
		messageId: string;
		actor: string;
		text: string;
		isError?: boolean;
		createdAt?: number;
	}): void => {
		deps.turnState.apply({
			type: "activity",
			id: `peer-reply:${reply.messageId}`,
			message: `${reply.actor} replied`,
			importance: "major",
			createdAt: reply.createdAt,
		});
		if (reply.isError) {
			deps.turnState.apply({
				type: "system",
				content: `${reply.actor}: ${reply.text}`,
				isError: true,
				createdAt: reply.createdAt,
			});
		} else {
			deps.turnState.apply({
				type: "text",
				content: reply.text,
				createdAt: reply.createdAt,
			});
		}
		deps.requestRender();
	};

	const channelPoller = createPeerChannelPoller({
		cwd: deps.cwd,
		channelHome: deps.channelHome,
		onPeers: handlePeers,
		onReply: handleReply,
	});

	const activityPoller = createPeerActivityPoller({
		cwd: deps.cwd,
		activityHome: deps.activityHome,
		onEvent: (event) => {
			for (const turnEvent of peerActivityToTurnEvents(event)) {
				deps.turnState.apply(turnEvent);
			}
			deps.requestRender();
		},
	});

	return {
		handlePeers,
		handleReply,
		pollNow: () => channelPoller.pollNow(),
		start: () => {
			channelPoller.start();
			activityPoller.start();
		},
		stop: () => {
			channelPoller.stop();
			activityPoller.stop();
		},
	};
}
