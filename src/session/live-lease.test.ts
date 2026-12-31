import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireSessionLease,
	readActiveSessionLease,
	releaseSessionLease,
} from "./live-lease.ts";
import { loadSessionMeta, setSessionTitle } from "./meta.ts";
import { appendMessage, createSession, forkSession, listRecentProjects, readSession } from "./store.ts";

describe("live session lease & fork conflict detection", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	function makeEnv() {
		const home = mkdtempSync(join(tmpdir(), "nakata-lease-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "nakata-lease-cwd-"));
		dirs.push(home, cwd);
		return { home, cwd };
	}

	test("same PID does not self-conflict, while another live PID triggers conflict", () => {
		const { home, cwd } = makeEnv();
		const sessionId = "11111111-1111-4111-8111-111111111111";

		const acquired = acquireSessionLease(cwd, sessionId, { home, pid: 1001, tty: "ttys004" });
		expect(acquired).not.toBeNull();
		expect(acquired?.pid).toBe(1001);
		expect(acquired?.tty).toBe("ttys004");

		// Holder reading its own lease gets null (no self-conflict).
		expect(
			readActiveSessionLease(cwd, sessionId, { home, pid: 1001, isAlive: () => true }),
		).toBeNull();

		// A second live process sees the active holder.
		const conflict = readActiveSessionLease(cwd, sessionId, {
			home,
			pid: 2002,
			isAlive: (pid) => pid === 1001,
		});
		expect(conflict).not.toBeNull();
		expect(conflict?.pid).toBe(1001);
		expect(conflict?.tty).toBe("ttys004");
		expect(conflict?.sessionId).toBe(sessionId);
	});

	test("stale lease from a dead PID is automatically reaped and returns null", () => {
		const { home, cwd } = makeEnv();
		const sessionId = "22222222-2222-4222-8222-222222222222";

		acquireSessionLease(cwd, sessionId, { home, pid: 999999 });
		const conflict = readActiveSessionLease(cwd, sessionId, {
			home,
			pid: 2002,
			isAlive: () => false,
		});
		expect(conflict).toBeNull();

		// Even if isAlive later returns true, the stale lease file was already reaped.
		expect(
			readActiveSessionLease(cwd, sessionId, {
				home,
				pid: 2002,
				isAlive: () => true,
			}),
		).toBeNull();
	});

	test("releaseSessionLease is PID-guarded so another process cannot steal/delete an owner's lease", () => {
		const { home, cwd } = makeEnv();
		const sessionId = "33333333-3333-4333-8333-333333333333";

		acquireSessionLease(cwd, sessionId, { home, pid: 1001 });
		// Non-owner cannot release.
		expect(releaseSessionLease(cwd, sessionId, { home, pid: 2002 })).toBe(false);
		expect(
			readActiveSessionLease(cwd, sessionId, { home, pid: 2002, isAlive: () => true })?.pid,
		).toBe(1001);

		// Owner releases cleanly.
		expect(releaseSessionLease(cwd, sessionId, { home, pid: 1001 })).toBe(true);
		expect(
			readActiveSessionLease(cwd, sessionId, { home, pid: 2002, isAlive: () => true }),
		).toBeNull();
	});

	test("a symlinked cwd alias resolves to the same lease as the real workspace path", () => {
		const { home, cwd: real } = makeEnv();
		const alias = join(home, "alias-cwd");
		symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
		const sessionId = "44444444-4444-4444-8444-444444444444";

		acquireSessionLease(alias, sessionId, { home, pid: 1001, tty: "ttys001" });
		const conflict = readActiveSessionLease(real, sessionId, {
			home,
			pid: 2002,
			isAlive: (pid) => pid === 1001,
		});
		expect(conflict?.pid).toBe(1001);
	});

	test("forkSession clones full conversation history and carries over title with (fork) suffix", () => {
		const { home, cwd } = makeEnv();
		const orig = createSession(cwd, home);
		appendMessage(orig, { type: "user", content: "Design concurrent session fork UX" });
		appendMessage(orig, { type: "assistant", content: "Use per-session PID leases and prompt to fork." });
		setSessionTitle(cwd, orig.id, "Session Fork UX", home);

		const forked = forkSession(orig.id, cwd, home);
		expect(forked.id).not.toBe(orig.id);
		const origMsgs = readSession(orig.id, cwd, home);
		const forkedMsgs = readSession(forked.id, cwd, home);
		expect(forkedMsgs.length).toBe(origMsgs.length);
		expect(forkedMsgs.map((m) => m.content)).toEqual(origMsgs.map((m) => m.content));
		expect(loadSessionMeta(cwd, forked.id, home).title).toBe("Session Fork UX (fork)");

		// Forking an already-forked session does not stack "(fork) (fork)".
		const secondFork = forkSession(forked.id, cwd, home);
		expect(loadSessionMeta(cwd, secondFork.id, home).title).toBe("Session Fork UX (fork)");

		// Writing to the fork leaves the original untouched.
		appendMessage(forked, { type: "user", content: "Independent branch message" });
		expect(readSession(orig.id, cwd, home).length).toBe(2);
		expect(readSession(forked.id, cwd, home).length).toBe(3);
	});

	test("listRecentProjects skips temporary directories and surfaces real workspaces", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-proj-home-"));
		const realProject = "/Users/example/projects/my-real-workspace";
		const tempProject = "/tmp/nakata-ephemeral-test-dir";
		dirs.push(home);

		const s1 = createSession(realProject, home);
		appendMessage(s1, { type: "user", content: "Real project task" });
		const s2 = createSession(tempProject, home);
		appendMessage(s2, { type: "user", content: "Temp test task" });

		const recent = listRecentProjects(home, 20);
		expect(recent.some((p) => p.cwd === realProject)).toBe(true);
		expect(recent.some((p) => p.cwd === tempProject)).toBe(false);
	});
});
