import type { TranscriptAttachment, TurnState } from "../interactive-core/turn-state.ts";
import {
	listPeerChannels,
	type PeerChannelPeer,
	peerClientAwake,
	resolvePeerChannel,
	sendPeerOperatorMessage,
} from "../peer-mcp/channel.ts";
import type { InputState } from "./input-state.ts";
import { parsePeerComposerCommand } from "./peer-command.ts";

export interface PeerComposerDeps {
	cwd: string;
	peerChannelHome: string | undefined;
	pollNow: () => void;
	getChannels: () => PeerChannelPeer[];
	setChannels: (peers: PeerChannelPeer[]) => void;
	getTarget: () => PeerChannelPeer | null;
	setTarget: (peer: PeerChannelPeer | null) => void;
	attachmentMetadata: () => TranscriptAttachment[];
	clearAttachments: () => void;
	turnState: TurnState;
	requestRender: () => void;
	appendHistory: (text: string) => void;
	input: InputState;
	submit: (text: string) => void;
}

export interface PeerComposer {
	refreshPeerChannels: () => PeerChannelPeer[];
	peerListText: () => string;
	sendComposerToPeer: (peer: PeerChannelPeer, text: string) => boolean;
	handlePeerCommand: (text: string) => boolean;
	submitComposer: (text: string) => void;
}

/**
 * ChatGPT peer-composer command surface (list / local / select / send).
 * Owns no long-lived state itself; channels and the active target stay in the
 * caller and are reached through the accessor deps.
 */
export function createPeerComposer(deps: PeerComposerDeps): PeerComposer {
	const refreshPeerChannels = (): PeerChannelPeer[] => {
		deps.pollNow();
		deps.setChannels(listPeerChannels(deps.cwd, deps.peerChannelHome));
		return deps.getChannels();
	};

	const peerListText = (): string => {
		const peers = refreshPeerChannels();
		if (peers.length === 0) {
			return "No ChatGPT peers are online. Start nakata-peer-mcp, then use /peer <name>.";
		}
		const target = deps.getTarget();
		const rows = peers.map((peer) => {
			const selected = target?.peerId === peer.peerId ? "*" : " ";
			const state = peerClientAwake(peer) ? "● recently polled" : "○ queue only";
			return `${selected} ${peer.actor} [${peer.peerId}] · ${state}${peer.branch ? ` · ${peer.branch}` : ""}`;
		});
		return [
			"ChatGPT peers:",
			...rows,
			`Composer target: ${target?.actor ?? "local Nakata"}`,
			"Use /peer A, /peer A <message>, /peer send B <message>, or /peer local.",
		].join("\n");
	};

	const sendComposerToPeer = (peer: PeerChannelPeer, text: string): boolean => {
		const body = text.trim();
		if (!body) return false;
		const attachments = deps.attachmentMetadata();
		let payload = body;
		if (attachments.length > 0) {
			const refs = attachments.map((attachment) => {
				const path = attachment.path ? ` · ${attachment.path}` : "";
				return `[${attachment.kind}] ${attachment.name}${path}`;
			});
			payload = `${body}\n\nAttached local references:\n${refs.join("\n")}`;
		}
		try {
			const message = sendPeerOperatorMessage(deps.cwd, peer.peerId, payload, deps.peerChannelHome);
			deps.clearAttachments();
			deps.turnState.apply({
				type: "user",
				content: body,
				attachments,
			});
			deps.turnState.apply({
				type: "activity",
				id: `peer-send:${message.id}`,
				message: peerClientAwake(peer)
					? `Queued for ${peer.actor} · ChatGPT client recently polled · ${message.id}`
					: `Queued for ${peer.actor} · no live ChatGPT turn · ${message.id}`,
				importance: "quiet",
				createdAt: message.createdAt,
			});
			deps.requestRender();
			return true;
		} catch (error) {
			deps.turnState.apply({
				type: "system",
				content: `Could not send to ${peer.actor}: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			});
			if (
				!listPeerChannels(deps.cwd, deps.peerChannelHome).some((item) => item.peerId === peer.peerId)
			) {
				deps.setTarget(null);
			}
			deps.requestRender();
			return false;
		}
	};

	const handlePeerCommand = (text: string): boolean => {
		const command = parsePeerComposerCommand(text);
		if (!command) return false;

		if (command.kind === "list") {
			deps.turnState.apply({ type: "system", content: peerListText(), isError: false });
			deps.requestRender();
			return true;
		}
		if (command.kind === "local") {
			deps.setTarget(null);
			deps.turnState.apply({
				type: "system",
				content: "Composer target: local Nakata.",
				isError: false,
			});
			deps.requestRender();
			return true;
		}

		const peer = resolvePeerChannel(deps.cwd, command.target, deps.peerChannelHome);
		if (!peer) {
			deps.turnState.apply({
				type: "system",
				content: `No unique online ChatGPT peer matches ${command.target}.\n\n${peerListText()}`,
				isError: true,
			});
			deps.requestRender();
			return true;
		}
		if (command.kind === "send") {
			if (command.select) deps.setTarget(peer);
			sendComposerToPeer(peer, command.message);
			return true;
		}

		deps.setTarget(peer);
		deps.turnState.apply({
			type: "system",
			content: `Composer target: ${peer.actor}. Plain messages now go to this peer; slash commands stay local. Use /peer local to return.`,
			isError: false,
		});
		deps.requestRender();
		return true;
	};

	const submitComposer = (text: string): void => {
		if (!text.trim()) return;
		if (handlePeerCommand(text)) return;
		const target = deps.getTarget();
		if (target && !text.startsWith("/")) {
			deps.appendHistory(text);
			if (deps.input.history[deps.input.history.length - 1] !== text) {
				deps.input.history = [...deps.input.history, text].slice(-1000);
			}
			sendComposerToPeer(target, text);
			return;
		}
		deps.submit(text);
	};

	return { refreshPeerChannels, peerListText, sendComposerToPeer, handlePeerCommand, submitComposer };
}
