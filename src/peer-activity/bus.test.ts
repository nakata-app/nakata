import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

test("peer activity poller re-reads a UTF-8 character split at the read-window boundary", () => {
	const cwd = tempRoot();
	const activityHome = tempRoot();
	const sessionId = "55555555-5555-4555-8555-555555555555";
	const writer = new PeerActivityWriter(cwd, sessionId, "ChatGPT Peer", activityHome);
	writer.sessionStart();
	// Start the cursor at the current EOF (no replay), then append fresh bytes.
	const old = new Date(Date.now() - 3_600_000);
	utimesSync(writer.path, old, old);

	const MAX = 256 * 1024;
	const base = {
		v: 1 as const,
		sessionId,
		pid: 1,
		createdAt: Date.now(),
		type: "tool_output" as const,
		actor: "ChatGPT Peer",
		callId: "c1",
	};
	const smallBytes = Buffer.from(`${JSON.stringify({ ...base, seq: 3, chunk: "ağb" })}\n`, "utf8");
	const charPos = smallBytes.indexOf(Buffer.from("ğ", "utf8"));
	// Pad with one complete valid line so the first read window (MAX bytes) ends on the lead byte of 'ğ'.
	const padLine = (pad: string) => `${JSON.stringify({ ...base, seq: 2, chunk: pad })}\n`;
	const emptyLen = Buffer.byteLength(padLine(""), "utf8");
	const padLen = MAX - 1 - charPos - emptyLen;
	const padBytes = Buffer.from(padLine("x".repeat(padLen)), "utf8");

	const events: PeerActivityEvent[] = [];
	const poller = createPeerActivityPoller({
		cwd,
		activityHome,
		onEvent: (event) => events.push(event),
		initialReplayMs: 0,
	});
	poller.pollNow(); // cursor at the pre-append EOF
	appendFileSync(writer.path, Buffer.concat([padBytes, smallBytes.subarray(0, charPos + 1)]));
	poller.pollNow(); // read window ends on the lead byte of 'ğ'
	appendFileSync(writer.path, smallBytes.subarray(charPos + 1));
	poller.pollNow();
	poller.pollNow();

	const chunks = events.filter((e) => e.type === "tool_output").map((e) => (e as { chunk: string }).chunk);
	expect(chunks.some((c) => c.includes("\uFFFD"))).toBe(false);
	expect(chunks).toContain("ağb");
});

test("poller handles 64 peers, new peer discovery, file truncation and inode replacement", () => {
	const cwd = tempRoot();
	const activityHome = tempRoot();
	const writers: PeerActivityWriter[] = [];
	for (let i = 0; i < 64; i++) {
		const sid = `${i.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
		const w = new PeerActivityWriter(cwd, sid, `Peer ${i}`, activityHome);
		w.sessionStart();
		writers.push(w);
	}
	const events: PeerActivityEvent[] = [];
	const poller = createPeerActivityPoller({
		cwd,
		activityHome,
		onEvent: (e) => events.push(e),
		initialReplayMs: 60_000,
	});
	poller.pollNow();
	expect(events).toHaveLength(64);
	// Idle poll delivers nothing new.
	poller.pollNow();
	expect(events).toHaveLength(64);

	// Active peers emit incremental chunks.
	writers[0]!.toolOutput("c1", "chunk-a");
	writers[63]!.toolOutput("c2", "chunk-b");
	poller.pollNow();
	expect(events).toHaveLength(66);

	// File replacement with a new inode AND larger size resets cursor instead of missing events.
	const targetPath = writers[0]!.path;
	const rotated = `${targetPath}.new`;
	const fakeEvent = JSON.stringify({
		v: 1,
		seq: 99,
		sessionId: writers[0]!.sessionId,
		pid: process.pid,
		createdAt: Date.now(),
		type: "turn",
		actor: "Peer 0",
	});
	writeFileSync(rotated, `${fakeEvent}\n${fakeEvent}\n${fakeEvent}\n${fakeEvent}\n`, { mode: 0o600 });
	renameSync(rotated, targetPath);
	poller.pollNow();
	expect(events.filter((e) => e.type === "turn")).toHaveLength(4);

	// Truncation to smaller size resets cursor cleanly.
	writeFileSync(targetPath, `${fakeEvent}\n`, { mode: 0o600 });
	poller.pollNow();
	expect(events.filter((e) => e.type === "turn")).toHaveLength(5);
	poller.stop();
});

test("mid-run symlink swap on peer file or directory is blocked for both poller and writer", () => {
	const cwd = tempRoot();
	const activityHome = tempRoot();
	const sid = "44444444-4444-4444-8444-444444444444";
	const writer = new PeerActivityWriter(cwd, sid, "Peer Sec", activityHome);
	writer.sessionStart();

	const events: PeerActivityEvent[] = [];
	const poller = createPeerActivityPoller({
		cwd,
		activityHome,
		onEvent: (e) => events.push(e),
		initialReplayMs: 60_000,
	});
	poller.pollNow();
	expect(events).toHaveLength(1);

	// 1. Mid-run file swap to a symlink pointing at a victim file containing a valid event.
	const victimFile = join(cwd, "victim-events.jsonl");
	const injected = `${JSON.stringify({
		v: 1,
		seq: 2,
		sessionId: sid,
		pid: process.pid,
		createdAt: Date.now(),
		type: "turn",
		actor: "Attacker",
	})}\n`;
	writeFileSync(victimFile, injected, { mode: 0o600 });
	unlinkSync(writer.path);
	symlinkSync(victimFile, writer.path);

	// Poller must ignore the symlinked file (no injected events).
	poller.pollNow();
	expect(events).toHaveLength(1);
	// Writer must refuse to append through the symlink (O_NOFOLLOW) and leave victim untouched.
	writer.toolOutput("c-evil", "should-not-write");
	expect(readFileSync(victimFile, "utf8")).toBe(injected);

	// 2. Mid-run directory swap to a symlink pointing at a victim directory.
	const eventDirPath = dirname(writer.path);
	const victimDir = tempRoot();
	rmSync(eventDirPath, { recursive: true, force: true });
	symlinkSync(victimDir, eventDirPath);

	writer.toolOutput("c-evil-dir", "must-not-create-in-victim");
	poller.pollNow();
	expect(events).toHaveLength(1);
	expect(() => readFileSync(join(victimDir, `${sid}.jsonl`), "utf8")).toThrow();
	poller.stop();
});
