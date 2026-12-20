import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, listSessions } from "../../session/jsonl-store.ts";
import { sessionsCommand, } from "./sessions.ts";

let home = "";

// The command resolves the store through runtimeHome(), which prefers
// SVELKA_RUNTIME_HOME. Point it at a temp dir so tests never touch the real
// ~/.svelka (node:os homedir() is cached, so HOME alone is not enough).
const realRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const realNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "svelka-sessions-cmd-"));
	// nakataEnv prefers NAKATA_* over SVELKA_*, and this machine exports
	// NAKATA_RUNTIME_HOME globally, so both must point at the temp home or
	// sessions leak into the real ~/.nakata and the list comes back empty.
	process.env.SVELKA_RUNTIME_HOME = home;
	process.env.NAKATA_RUNTIME_HOME = home;
});
afterEach(() => {
	if (realRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = realRuntimeHome;
	if (realNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = realNakataRuntimeHome;
	rmSync(home, { recursive: true, force: true });
});

function execute(args: string[], cwd: string) {
	return sessionsCommand.execute(
		{ args, raw: `/sessions ${args.join(" ")}`.trimEnd() },
		{
			cwd,
			sessionId: "sess",
			sessionPath: "",
			model: "",
			settings: {},
			toolNames: [],
			commands: [],
		},
	);
}

describe("/sessions --json", () => {
	test("returns a parseable JSON array of session entries", async () => {
		const cwd = "/workspace/json";
		const first = createSession(cwd, home);
		appendMessage(first, { type: "user", content: "first session prompt" });
		const second = createSession(cwd, home);
		appendMessage(second, { type: "user", content: "second session prompt" });

		const result = await execute(["--json"], cwd);
		expect(result.isError).toBeUndefined();
		const parsed = JSON.parse(result.content) as Array<Record<string, unknown>>;
		expect(Array.isArray(parsed)).toBe(true);
		expect(parsed).toHaveLength(2);
		const byId = new Map(parsed.map((entry) => [entry.id, entry]));
		expect(byId.has(first.id)).toBe(true);
		expect(byId.has(second.id)).toBe(true);
		expect(byId.get(first.id)?.firstUserLine).toBe("first session prompt");
		expect(typeof byId.get(first.id)?.mtimeMs).toBe("number");
	});

	test("--json flag is stripped before resolving the project path", async () => {
		const cwd = "/workspace/flag-order";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "flag order ok" });

		const result = await execute(["--json", cwd], cwd);
		const parsed = JSON.parse(result.content) as Array<{ id: string }>;
		expect(parsed.some((entry) => entry.id === session.id)).toBe(true);
	});

	test("returns an empty array when no sessions exist", async () => {
		const result = await execute(["--json"], "/workspace/empty");
		expect(JSON.parse(result.content)).toEqual([]);
	});
});

describe("/sessions delete", () => {
	test("removes the session from the store", async () => {
		const cwd = "/workspace/delete";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "doomed" });
		expect(listSessions(cwd, home)).toHaveLength(1);

		const result = await execute(["delete", session.id], cwd);
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("Deleted");
		expect(listSessions(cwd, home)).toHaveLength(0);
	});

	test("reports unknown ids honestly", async () => {
		const result = await execute(["delete", "no-such-id"], "/workspace/delete");
		expect(result.isError).toBe(true);
		expect(result.content).toContain("No session found");
	});

	test("requires an id argument", async () => {
		const result = await execute(["delete"], "/workspace/delete");
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Usage");
	});

	test("history command exposes an older page explicitly", async () => {
		const cwd = "/workspace/history-page";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "old" });
		appendMessage(session, { type: "assistant", content: "middle" });
		appendMessage(session, { type: "user", content: "new" });

		const result = await execute(
			["history", session.id, "--page-size", "2"],
			cwd,
		);
		const page = JSON.parse(result.content) as {
			messages: Array<{ content: string }>;
			hasOlder: boolean;
			startIndex: number;
		};
		expect(page.messages.map((message) => message.content)).toEqual(["middle", "new"]);
		expect(page.hasOlder).toBe(true);
		const olderResult = await execute(
			[
				"history",
				session.id,
				"--page-size",
				"2",
				"--before-index",
				String(page.startIndex),
			],
			cwd,
		);
		const older = JSON.parse(olderResult.content) as {
			messages: Array<{ content: string }>;
			hasOlder: boolean;
		};
		expect(older.messages.map((message) => message.content)).toEqual(["old"]);
		expect(older.hasOlder).toBe(false);
	});
});

describe("/sessions archive", () => {
	test("archives and restores without deleting the transcript", async () => {
		const cwd = "/workspace/archive";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "keep this" });
		const archived = await execute(["archive", session.id], cwd);
		expect(archived.isError).toBeUndefined();
		expect(listSessions(cwd, home)).toHaveLength(0);
		const json = JSON.parse((await execute(["--json"], cwd)).content) as Array<{ archivedAt: number | null }>;
		expect(json[0]?.archivedAt).toEqual(expect.any(Number));
		const restored = await execute(["restore", session.id], cwd);
		expect(restored.isError).toBeUndefined();
		expect(listSessions(cwd, home)[0]?.id).toBe(session.id);
	});
});
