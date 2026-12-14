import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createPeerActivityPoller,
	type PeerActivityEvent,
	PeerActivityWriter,
} from "./bus.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-activity-"));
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

test("peer activity writer and poller stream a live tool lifecycle exactly once", () => {
	const cwd = tempRoot();
	const activityHome = tempRoot();
	const sessionId = "11111111-1111-4111-8111-111111111111";
	const writer = new PeerActivityWriter(cwd, sessionId, "ChatGPT Peer", activityHome);
	writer.sessionStart();
	writer.turn();
	writer.toolStart({ callId: "call-1", name: "Read", preview: "package.json" });
	writer.toolOutput("call-1", "partial\n");
	writer.toolFinish("call-1", "done", false);

	const events: PeerActivityEvent[] = [];
	const poller = createPeerActivityPoller({
		cwd,
		activityHome,
		onEvent: (event) => events.push(event),
		initialReplayMs: 60_000,
	});
	poller.pollNow();

	expect(events.map((event) => event.type)).toEqual([
		"session_start",
		"turn",
		"tool_start",
		"tool_output",
		"tool_finish",
	]);
	expect(events[2]).toMatchObject({
		type: "tool_start",
		sessionId,
		actor: "ChatGPT Peer",
		callId: "call-1",
		name: "Read",
		preview: "package.json",
	});

	writer.sessionEnd();
	poller.pollNow();
	expect(events.map((event) => event.type)).toEqual([
		"session_start",
		"turn",
		"tool_start",
		"tool_output",
		"tool_finish",
		"session_end",
	]);
	poller.pollNow();
	expect(events).toHaveLength(6);
	poller.stop();
});

test("base checkout and linked worktree share one peer activity scope", () => {
	const repo = tempRoot();
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.email", "peer-activity@example.invalid"]);
	git(repo, ["config", "user.name", "Peer Activity"]);
	writeFileSync(join(repo, "base.txt"), "base\n");
	git(repo, ["add", "base.txt"]);
	git(repo, ["commit", "-qm", "base"]);
	const worktreeParent = tempRoot();
	const worktree = join(worktreeParent, "linked");
	git(repo, ["worktree", "add", "-b", "peer-activity-linked", worktree]);
	const activityHome = tempRoot();
	const sessionId = "33333333-3333-4333-8333-333333333333";
	const writer = new PeerActivityWriter(repo, sessionId, "ChatGPT Peer A", activityHome);
	writer.sessionStart();
	writer.toolStart({ callId: "read-1", name: "Read", preview: "base.txt" });
	writer.toolFinish("read-1", "ok", false);

	const events: PeerActivityEvent[] = [];
	const poller = createPeerActivityPoller({
		cwd: worktree,
		activityHome,
		onEvent: (event) => events.push(event),
	});
	poller.pollNow();
	expect(events.map((event) => event.type)).toEqual([
		"session_start",
		"tool_start",
		"tool_finish",
	]);
	expect(events[1]).toMatchObject({ actor: "ChatGPT Peer A", name: "Read" });
	poller.stop();
});

test("peer activity writer refuses a symlinked event file", () => {
	const cwd = tempRoot();
	const activityHome = tempRoot();
	const sessionId = "22222222-2222-4222-8222-222222222222";
	const probe = new PeerActivityWriter(cwd, sessionId, "ChatGPT Peer", activityHome);
	mkdirSync(join(probe.path, ".."), { recursive: true });
	const victim = join(cwd, "victim.txt");
	writeFileSync(victim, "keep-me\n");
	symlinkSync(victim, probe.path);

	expect(
		() => new PeerActivityWriter(cwd, sessionId, "ChatGPT Peer", activityHome),
	).toThrow("peer activity refuses symlink");
	expect(readFileSync(victim, "utf8")).toBe("keep-me\n");
});
