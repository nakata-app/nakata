import { describe, expect, test } from "bun:test";
import { buildWorkbenchSnapshot } from "./snapshot.ts";

const usage = { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, turns: 3, context: 0, costUsd: 0, apiDurationMs: 0, codeChanges: { files: 2, added: 3, removed: 1 } };

describe("buildWorkbenchSnapshot", () => {
	test("uses persisted sessions and Git output without inventing a live agent", () => {
		const snapshot = buildWorkbenchSnapshot({ cwd: "/work" }, {
			listSessions: () => [{ id: "one", path: "/tmp/one", mtimeMs: 1700000000000, firstUserLine: JSON.stringify({ type: "user", content: "Fix the diff card please" }), seq: 4 }],
			loadUsage: () => usage,
			loadSessionMeta: () => ({}),
			readSession: () => [
				{ type: "assistant", content: "", timestamp: "2026-08-22T10:00:00Z", activity: { segments: [{ text: "I am checking the renderer", phase: "investigating" }] }, toolCalls: [{ id: "tool-1", name: "Bash", input: { command: "git diff --stat" } }] },
				{ type: "tool_result", toolCallId: "tool-1", toolName: "Bash", content: "src/view.ts", timestamp: "2026-08-22T10:00:01Z" },
			],
			runGit: (_cwd, args) => args[0] === "status" ? { stdout: " M src/view.ts\n?? notes.md\n", exitCode: 0 } : { stdout: "diff --git a/src/view.ts b/src/view.ts\n+new line\n", exitCode: 0 },
			now: () => 99,
		});
		expect(snapshot.selectedSession?.state).toBe("open-record");
		expect(snapshot.selectedSession?.title).toBe("Fix the diff card please");
		expect(snapshot.activity).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Bash", detail: "git diff --stat", status: "complete" })]));
		expect(snapshot.changes).toEqual([{ path: "src/view.ts", status: "M", tracked: true }, { path: "notes.md", status: "??", tracked: false }]);
		expect(snapshot.diff).toMatchObject({ path: "src/view.ts", truncated: false });
	});

	test("honors only a known selected session and selected changed file", () => {
		const calls: string[][] = [];
		const snapshot = buildWorkbenchSnapshot({ cwd: "/work", selectedSessionId: "missing", selectedFile: "missing.ts" }, {
			listSessions: () => [{ id: "real", path: "/tmp/real", mtimeMs: 1, firstUserLine: undefined, closedAt: 2 }],
			loadUsage: () => usage,
			loadSessionMeta: () => ({ title: "Saved title" }),
			readSession: () => [],
			runGit: (_cwd, args) => { calls.push(args); return args[0] === "status" ? { stdout: " M safe.ts\n", exitCode: 0 } : { stdout: "diff", exitCode: 0 }; },
		});
		expect(snapshot.selectedSession?.id).toBe("real");
		expect(snapshot.selectedSession?.state).toBe("closed");
		expect(snapshot.selectedFile).toBe("safe.ts");
		expect(calls.at(-1)).toEqual(["diff", "--no-ext-diff", "--unified=3", "--", "safe.ts"]);
	});

	test("include flags skip unrequested sections while preserving parity when enabled", () => {
		let listCalls = 0;
		let readCalls = 0;
		let gitCalls = 0;
		const deps = {
			listSessions: () => {
				listCalls++;
				return [{ id: "s1", path: "/tmp/s1", mtimeMs: 10, firstUserLine: "hi", closedAt: undefined }];
			},
			loadUsage: () => usage,
			loadSessionMeta: () => ({ title: "S1" }),
			readSession: (id: string) => {
				readCalls++;
				return [{ type: "user" as const, content: `hello ${id}`, timestamp: "2026-08-22T10:00:00Z" }];
			},
			runGit: (_cwd: string, args: string[]) => {
				gitCalls++;
				return args[0] === "status" ? { stdout: " M a.ts\n", exitCode: 0 } : { stdout: "diff a.ts", exitCode: 0 };
			},
			now: () => 123,
		};

		// sessions only
		const sOnly = buildWorkbenchSnapshot({ cwd: "/work", include: { sessions: true, chat: false, git: false } }, deps);
		expect(listCalls).toBe(1);
		expect(readCalls).toBe(0);
		expect(gitCalls).toBe(0);
		expect(sOnly.sessions.length).toBe(1);
		expect(sOnly.chat).toEqual([]);
		expect(sOnly.changes).toEqual([]);

		// chat only (uses selectedSessionId directly without listing sessions)
		const cOnly = buildWorkbenchSnapshot({ cwd: "/work", selectedSessionId: "s1", include: { sessions: false, chat: true, git: false } }, deps);
		expect(listCalls).toBe(1);
		expect(readCalls).toBe(1);
		expect(gitCalls).toBe(0);
		expect(cOnly.sessions).toEqual([]);
		expect(cOnly.chat).toEqual([{ role: "user", text: "hello s1" }]);

		// git only
		const gOnly = buildWorkbenchSnapshot({ cwd: "/work", include: { sessions: false, chat: false, git: true } }, deps);
		expect(listCalls).toBe(1);
		expect(readCalls).toBe(1);
		expect(gitCalls).toBe(2);
		expect(gOnly.changes.length).toBe(1);
		expect(gOnly.diff.path).toBe("a.ts");
	});
});
