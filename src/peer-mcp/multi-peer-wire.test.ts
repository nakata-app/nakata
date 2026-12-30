import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { McpClient } from "../mcp/client.ts";
import {
	createPeerChannelPoller,
	sendPeerOperatorMessage,
} from "./channel.ts";

const BIN = resolve(dirname(import.meta.dir), "..", "bin", "svelka-peer-mcp.ts");
const cleanup: string[] = [];

afterEach(() => {
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function fixtureRepo(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-wire-repo-"));
	cleanup.push(root);
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "peer-wire@example.invalid"]);
	git(root, ["config", "user.name", "Peer Wire"]);
	writeFileSync(join(root, "shared.txt"), "base\n");
	git(root, ["add", "shared.txt"]);
	git(root, ["commit", "-qm", "base"]);
	return root;
}

function textBlock(result: Awaited<ReturnType<McpClient["callTool"]>>): string {
	const blocks = Array.isArray(result.content) ? result.content : [];
	return blocks.find((block) => block.type === "text")?.text ?? "";
}

test("two MCP peers receive distinct identities, worktrees, and writable filesystems", async () => {
	const root = fixtureRepo();
	const worktreeHome = mkdtempSync(join(tmpdir(), "svelka-peer-wire-worktrees-"));
	const activityHome = mkdtempSync(join(tmpdir(), "svelka-peer-wire-activity-"));
	const channelHome = mkdtempSync(join(tmpdir(), "svelka-peer-wire-channel-"));
	cleanup.push(worktreeHome, activityHome, channelHome);
	const base = git(root, ["rev-parse", "HEAD"]);

	const make = (id: string, name: string) =>
		new McpClient(
			{
				name: `peer-${id}`,
				command: process.execPath,
				args: [BIN],
				env: {
					SVELKA_PEER_ROOT: root,
					SVELKA_PEER_ID: id,
					SVELKA_PEER_NAME: name,
					SVELKA_PEER_WORKTREE_HOME: worktreeHome,
					SVELKA_PEER_ACTIVITY_HOME: activityHome,
					SVELKA_PEER_CHANNEL_HOME: channelHome,
					SVELKA_PEER_AUTO: "1",
					SVELKA_MEMORY_PER_TURN: "0",
				},
			},
			15_000,
		);
	const alpha = make("alpha-wire", "A");
	const beta = make("beta-wire", "B");

	try {
		await Promise.all([alpha.start(), beta.start()]);
		const [alphaContextRaw, betaContextRaw] = await Promise.all([
			alpha.callTool("PeerContext", { query: "alpha turn" }),
			beta.callTool("PeerContext", { query: "beta turn" }),
		]);
		const alphaContext = JSON.parse(textBlock(alphaContextRaw)) as {
			peerId: string;
			actor: string;
			cwd: string;
			workspaceIsolation: string;
			workspaceBranch: string;
			workspaceBaseSha: string;
		};
		const betaContext = JSON.parse(textBlock(betaContextRaw)) as typeof alphaContext;

		expect(alphaContext.peerId).toBe("alpha-wire");
		expect(betaContext.peerId).toBe("beta-wire");
		expect(alphaContext.actor).toBe("ChatGPT Peer A");
		expect(betaContext.actor).toBe("ChatGPT Peer B");
		expect(alphaContext.workspaceIsolation).toBe("worktree");
		expect(betaContext.workspaceIsolation).toBe("worktree");
		expect(alphaContext.workspaceBranch).toBe("svelka-peer/alpha-wire");
		expect(betaContext.workspaceBranch).toBe("svelka-peer/beta-wire");
		expect(alphaContext.workspaceBaseSha).toBe(base);
		expect(betaContext.workspaceBaseSha).toBe(base);
		expect(alphaContext.cwd).not.toBe(betaContext.cwd);

		const operatorMessage = sendPeerOperatorMessage(
			root,
			"alpha-wire",
			"message from Svelka TUI",
			channelHome,
		);
		const [alphaInboxRaw, betaInboxRaw] = await Promise.all([
			alpha.callTool("PeerInbox", {}),
			beta.callTool("PeerInbox", {}),
		]);
		const alphaInbox = JSON.parse(textBlock(alphaInboxRaw)) as {
			inbox: Array<{ id: string; text: string }>;
		};
		const betaInbox = JSON.parse(textBlock(betaInboxRaw)) as typeof alphaInbox;
		expect(alphaInbox.inbox).toHaveLength(1);
		expect(alphaInbox.inbox[0]).toMatchObject({
			id: operatorMessage.id,
			text: "message from Svelka TUI",
		});
		expect(betaInbox.inbox).toEqual([]);

		const replies: string[] = [];
		const replyPoller = createPeerChannelPoller({
			cwd: root,
			channelHome,
			onReply: (reply) => replies.push(`${reply.actor}:${reply.text}`),
		});
		replyPoller.pollNow();
		const peerReply = await alpha.callTool("PeerReply", {
			messageId: operatorMessage.id,
			text: "reply back to Svelka TUI",
		});
		expect(peerReply.isError).not.toBe(true);
		replyPoller.pollNow();
		expect(replies).toEqual(["ChatGPT Peer A:reply back to Svelka TUI"]);
		replyPoller.stop();

		const [alphaWrite, betaWrite] = await Promise.all([
			alpha.callTool("Write", {
				file_path: join(alphaContext.cwd, "peer.txt"),
				content: "alpha\n",
			}),
			beta.callTool("Write", {
				file_path: join(betaContext.cwd, "peer.txt"),
				content: "beta\n",
			}),
		]);
		expect(alphaWrite.isError).not.toBe(true);
		expect(betaWrite.isError).not.toBe(true);
		expect(readFileSync(join(alphaContext.cwd, "peer.txt"), "utf8")).toBe("alpha\n");
		expect(readFileSync(join(betaContext.cwd, "peer.txt"), "utf8")).toBe("beta\n");
		expect(readFileSync(join(root, "shared.txt"), "utf8")).toBe("base\n");
		expect(git(root, ["status", "--porcelain"])).toBe("");
	} finally {
		alpha.close();
		beta.close();
	}
});
