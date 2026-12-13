import { describe, expect, test } from "bun:test";
import type { PeerChannelPeer } from "../peer-mcp/channel.ts";
import { createTuiPeerPollers } from "./peer-pollers.ts";

describe("createTuiPeerPollers", () => {
	test("updates peer target when present and resets with system notice on disconnect", () => {
		let peerChannels: PeerChannelPeer[] = [];
		let peerTarget: PeerChannelPeer | null = {
			peerId: "p1",
			actor: "PeerA",
		} as PeerChannelPeer;
		const applied: unknown[] = [];
		let renders = 0;

		const pollers = createTuiPeerPollers({
			cwd: "/tmp",
			setPeerChannels: (peers) => {
				peerChannels = peers;
			},
			getPeerTarget: () => peerTarget,
			setPeerTarget: (peer) => {
				peerTarget = peer;
			},
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			requestRender: () => {
				renders += 1;
			},
		});

		const refreshedPeer = { peerId: "p1", actor: "PeerA" } as PeerChannelPeer;
		pollers.handlePeers([refreshedPeer]);
		expect(peerChannels).toEqual([refreshedPeer]);
		expect(peerTarget).toBe(refreshedPeer);
		expect(applied).toHaveLength(0);

		pollers.handlePeers([]);
		expect(peerTarget).toBeNull();
		expect(applied).toEqual([
			{
				type: "system",
				content: "PeerA disconnected; composer target returned to local Nakata.",
				isError: false,
			},
		]);
		expect(renders).toBe(2);
	});

	test("projects normal and error peer replies into TurnState", () => {
		const applied: unknown[] = [];
		const pollers = createTuiPeerPollers({
			cwd: "/tmp",
			setPeerChannels: () => {},
			getPeerTarget: () => null,
			setPeerTarget: () => {},
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			requestRender: () => {},
		});

		pollers.handleReply({
			messageId: "m1",
			actor: "PeerA",
			text: "Answer text",
			createdAt: 100,
		});
		pollers.handleReply({
			messageId: "m2",
			actor: "PeerA",
			text: "Timed out",
			isError: true,
			createdAt: 200,
		});

		expect(applied).toEqual([
			{
				type: "activity",
				id: "peer-reply:m1",
				message: "PeerA replied",
				importance: "major",
				createdAt: 100,
			},
			{ type: "text", content: "Answer text", createdAt: 100 },
			{
				type: "activity",
				id: "peer-reply:m2",
				message: "PeerA replied",
				importance: "major",
				createdAt: 200,
			},
			{ type: "system", content: "PeerA: Timed out", isError: true, createdAt: 200 },
		]);
	});
});
