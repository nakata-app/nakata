import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createPeerChannelPoller,
	listPeerChannels,
	PeerChannelEndpoint,
	resolvePeerChannel,
	sendPeerOperatorMessage,
} from "./channel.ts";

const roots: string[] = [];
const endpoints: PeerChannelEndpoint[] = [];

afterEach(() => {
	for (const endpoint of endpoints.splice(0)) endpoint.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function repo(): { root: string; linked: string } {
	const root = temp("svelka-peer-channel-repo-");
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "peer-channel@example.invalid"]);
	git(root, ["config", "user.name", "Peer Channel"]);
	writeFileSync(join(root, "base.txt"), "base\n");
	git(root, ["add", "base.txt"]);
	git(root, ["commit", "-qm", "base"]);
	const parent = temp("svelka-peer-channel-linked-");
	const linked = join(parent, "peer");
	git(root, ["worktree", "add", "-b", "peer-channel-linked", linked]);
	return { root, linked };
}

test("base checkout and linked worktree share live peer directory", () => {
	const { root, linked } = repo();
	const channelHome = temp("svelka-peer-channel-home-");
	const endpoint = new PeerChannelEndpoint({
		cwd: linked,
		peerId: "alpha",
		actor: "ChatGPT Peer A",
		sessionId: "session-alpha",
		branch: "svelka-peer/alpha",
		channelHome,
	});
	endpoints.push(endpoint);

	const peers = listPeerChannels(root, channelHome);
	expect(peers).toHaveLength(1);
	expect(peers[0]).toMatchObject({
		peerId: "alpha",
		actor: "ChatGPT Peer A",
		branch: "svelka-peer/alpha",
	});
	expect(peers[0]?.clientSeenAt).toBe(0);
	endpoint.markClientSeen();
	const awakePeer = listPeerChannels(root, channelHome)[0];
	expect(awakePeer?.clientSeenAt).toBeGreaterThan(0);
	expect(resolvePeerChannel(root, "A", channelHome)?.peerId).toBe("alpha");
});

test("operator messages target one peer and remain pending until reply", () => {
	const { root } = repo();
	const channelHome = temp("svelka-peer-channel-home-");
	const alpha = new PeerChannelEndpoint({
		cwd: root,
		peerId: "alpha",
		actor: "ChatGPT Peer A",
		sessionId: "session-alpha",
		branch: "svelka-peer/alpha",
		channelHome,
	});
	const beta = new PeerChannelEndpoint({
		cwd: root,
		peerId: "beta",
		actor: "ChatGPT Peer B",
		sessionId: "session-beta",
		branch: "svelka-peer/beta",
		channelHome,
	});
	endpoints.push(alpha, beta);

	const message = sendPeerOperatorMessage(root, "alpha", "inspect query.ts", channelHome);
	expect(alpha.pendingMessages()).toEqual([message]);
	expect(beta.pendingMessages()).toEqual([]);

	const replies: string[] = [];
	const poller = createPeerChannelPoller({
		cwd: root,
		channelHome,
		onReply: (reply) => replies.push(`${reply.actor}:${reply.text}`),
	});
	poller.pollNow();
	expect(replies).toEqual([]);

	alpha.reply(message.id, "done");
	poller.pollNow();
	expect(replies).toEqual(["ChatGPT Peer A:done"]);
	expect(alpha.pendingMessages()).toEqual([]);
	poller.pollNow();
	expect(replies).toHaveLength(1);
	poller.stop();
});

test("a live peer id cannot be stolen by a second process session", () => {
	const { root } = repo();
	const channelHome = temp("svelka-peer-channel-home-");
	const first = new PeerChannelEndpoint({
		cwd: root,
		peerId: "stable",
		actor: "ChatGPT Peer Stable",
		sessionId: "session-one",
		branch: null,
		channelHome,
	});
	endpoints.push(first);
	expect(
		() =>
			new PeerChannelEndpoint({
				cwd: root,
				peerId: "stable",
				actor: "ChatGPT Peer Other",
				sessionId: "session-two",
				branch: null,
				channelHome,
			}),
	).toThrow("already connected");
});

test("markClientSeen throttles rapid disk writes while updating immediately on first call and after 1s", async () => {
	const { root } = repo();
	const channelHome = temp("svelka-peer-channel-home-");
	const endpoint = new PeerChannelEndpoint({
		cwd: root,
		peerId: "throttled",
		actor: "ChatGPT Peer T",
		sessionId: "session-throttled",
		branch: null,
		channelHome,
	});
	endpoints.push(endpoint);

	const peersBefore = listPeerChannels(root, channelHome);
	expect(peersBefore[0]?.clientSeenAt).toBe(0);
	endpoint.markClientSeen();
	const firstPeers = listPeerChannels(root, channelHome);
	const firstSeen = firstPeers[0]!.clientSeenAt;
	expect(firstSeen).toBeGreaterThan(0);

	// Subsequent rapid calls within 1000ms must not rewrite the presence file
	const peerFile = (endpoint as unknown as { recordPath: string }).recordPath;
	const inoBefore = statSync(peerFile).ino;
	for (let i = 0; i < 20; i++) endpoint.markClientSeen();
	expect(statSync(peerFile).ino).toBe(inoBefore);

	// After >= 1000ms, markClientSeen flushes a fresh record to disk
	await Bun.sleep(1050);
	endpoint.markClientSeen();
	const laterSeen = listPeerChannels(root, channelHome)[0]!.clientSeenAt;
	expect(laterSeen).toBeGreaterThan(firstSeen);
});

test("10WH listPeerChannels caches peer reads by dir mtime while evicting stale peers and observing new registrations", () => {
	const { root } = repo();
	const channelHome = temp("svelka-peer-channel-cache-");
	const ep1 = new PeerChannelEndpoint({
		cwd: root,
		peerId: "cache-one",
		actor: "ChatGPT Peer 1",
		sessionId: "s-cache-1",
		branch: null,
		channelHome,
	});
	endpoints.push(ep1);
	expect(listPeerChannels(root, channelHome).map((p) => p.peerId)).toEqual(["cache-one"]);

	// Second registration atomically renames into peers dir -> bumps mtime -> cache sees it immediately.
	const ep2 = new PeerChannelEndpoint({
		cwd: root,
		peerId: "cache-two",
		actor: "ChatGPT Peer 2",
		sessionId: "s-cache-2",
		branch: null,
		channelHome,
	});
	endpoints.push(ep2);
	expect(listPeerChannels(root, channelHome).map((p) => p.peerId)).toEqual(["cache-one", "cache-two"]);

	// Closing ep1 unlinks its file -> cache immediately reflects removal.
	ep1.close();
	expect(listPeerChannels(root, channelHome).map((p) => p.peerId)).toEqual(["cache-two"]);
});
