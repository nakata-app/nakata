import { describe, expect, test } from "bun:test";
import type { TranscriptAttachment, TurnEvent, TurnState } from "../interactive-core/turn-state.ts";
import type { PeerChannelPeer } from "../peer-mcp/channel.ts";
import type { InputState } from "./input-state.ts";
import { createPeerComposer } from "./peer-composer.ts";

function harness() {
	let target: PeerChannelPeer | null = null;
	let channels: PeerChannelPeer[] = [];
	const events: TurnEvent[] = [];
	const submitted: string[] = [];
	const history: string[] = [];
	let renders = 0;
	const input: InputState = { text: "", cursor: 0, history: [], historyIndex: -1 };

	const composer = createPeerComposer({
		cwd: process.cwd(),
		peerChannelHome: undefined,
		pollNow: () => {},
		getChannels: () => channels,
		setChannels: (peers) => {
			channels = peers;
		},
		getTarget: () => target,
		setTarget: (peer) => {
			target = peer;
		},
		attachmentMetadata: (): TranscriptAttachment[] => [],
		clearAttachments: () => {},
		turnState: { apply: (event: TurnEvent) => events.push(event) } as unknown as TurnState,
		requestRender: () => {
			renders++;
		},
		appendHistory: (text) => history.push(text),
		input,
		submit: (text) => submitted.push(text),
	});

	return {
		composer,
		events,
		submitted,
		history,
		input,
		renders: () => renders,
		setTarget: (peer: PeerChannelPeer | null) => {
			target = peer;
		},
	};
}

describe("createPeerComposer.submitComposer", () => {
	test("ignores blank input", () => {
		const h = harness();
		h.composer.submitComposer("   ");
		expect(h.submitted).toEqual([]);
		expect(h.renders()).toBe(0);
	});

	test("plain text with no target goes to the local submit path", () => {
		const h = harness();
		h.composer.submitComposer("hello");
		expect(h.submitted).toEqual(["hello"]);
	});

	test("/peer local clears the target and reports it", () => {
		const h = harness();
		h.composer.submitComposer("/peer local");
		expect(h.submitted).toEqual([]);
		expect(h.events).toHaveLength(1);
		expect(h.events[0]).toMatchObject({ type: "system", content: "Composer target: local Nakata." });
	});

	test("unknown-peer selection reports an error and does not submit", () => {
		const h = harness();
		h.composer.submitComposer("/peer definitely-not-a-real-peer-xyz");
		expect(h.submitted).toEqual([]);
		expect(h.events.some((e) => e.type === "system" && e.isError)).toBe(true);
	});

	test("non-peer slash commands fall through to the local submit path", () => {
		const h = harness();
		h.composer.submitComposer("/help");
		expect(h.submitted).toEqual(["/help"]);
	});
});
