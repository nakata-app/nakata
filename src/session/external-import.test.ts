import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	importExternalSession,
	learnExternalTaste,
	listExternalSessions,
	sourceFromArg,
} from "./external-import.ts";
import { deleteSession, projectDir, readSession } from "./store.ts";

// The correction store refuses a symlinked ancestor (macOS /tmp is one), and
// createSession/readSession key off SVELKA_RUNTIME_HOME (os.homedir() is
// cached, so a mid-process HOME change would not be picked up) — realpath +
// env override mirrors session-harvest.test.ts.
let root: string;
let home: string; // SVELKA_RUNTIME_HOME: where svelka's OWN sessions + corrections live
let extHome: string; // fake ~ for the foreign CLI's on-disk transcripts
let cwd: string;
let prevHome: string | undefined;
let prevNakataHome: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "external-import-"));
	home = join(root, "home");
	extHome = join(root, "ext-home");
	cwd = join(root, "cwd");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	prevHome = process.env.SVELKA_RUNTIME_HOME;
	prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	process.env.SVELKA_RUNTIME_HOME = home;
	// nakataEnv() prefers NAKATA_*; a shell-exported NAKATA_RUNTIME_HOME would
	// otherwise shadow this isolation and hit the operator's real sessions.
	process.env.NAKATA_RUNTIME_HOME = home;
});

afterEach(() => {
	if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevHome;
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	rmSync(root, { recursive: true, force: true });
});

function writeClaudeSession(id: string, lines: Array<Record<string, unknown>>): void {
	const dir = join(extHome, ".claude", "projects", "proj1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
}

function writeCodexSession(id: string, lines: Array<Record<string, unknown>>): void {
	const dir = join(extHome, ".codex", "sessions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
}

function writeHermesSession(id: string, body: unknown): void {
	const dir = join(extHome, ".hermes", "sessions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.json`), JSON.stringify({ request: { body } }));
}

describe("sourceFromArg", () => {
	test("recognizes the three sources, with or without the @ sigil", () => {
		expect(sourceFromArg("claude")).toBe("claude");
		expect(sourceFromArg("@claude")).toBe("claude");
		expect(sourceFromArg("@Codex")).toBe("codex");
		expect(sourceFromArg("@hermes")).toBe("hermes");
	});

	test("anything else is not an external source (falls through to normal resume)", () => {
		expect(sourceFromArg("abc123")).toBeUndefined();
		expect(sourceFromArg("@gemini")).toBeUndefined();
		expect(sourceFromArg("")).toBeUndefined();
	});
});

describe("listExternalSessions", () => {
	test("parses Claude Code's jsonl transcript format, newest first", () => {
		writeClaudeSession("older", [
			{ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "first" } },
		]);
		writeClaudeSession("newer", [
			{ type: "user", timestamp: "2026-01-02T00:00:00Z", message: { role: "user", content: "second" } },
		]);
		// mtime, not the timestamp field, drives ordering (matches the source impl).
		const older = join(extHome, ".claude", "projects", "proj1", "older.jsonl");
		const newer = join(extHome, ".claude", "projects", "proj1", "newer.jsonl");
		const past = new Date(Date.now() - 60_000);
		const now = new Date();
		utimesSync(older, past, past);
		utimesSync(newer, now, now);

		const sessions = listExternalSessions("claude", extHome);
		expect(sessions.map((s) => s.id)).toEqual(["newer", "older"]);
		expect(sessions[0]?.messages).toEqual([{ role: "user", content: "second", timestamp: "2026-01-02T00:00:00Z" }]);
	});

	test("strips local-command-caveat / command-* wrapper tags Claude Code embeds", () => {
		writeClaudeSession("s1", [
			{
				type: "user",
				message: {
					role: "user",
					content: "<command-name>foo</command-name><command-message>bar</command-message>real text",
				},
			},
		]);
		const sessions = listExternalSessions("claude", extHome);
		expect(sessions[0]?.messages[0]?.content).toBe("real text");
	});

	test("parses Codex's response_item/message rollout format", () => {
		writeCodexSession("rollout-1", [
			{ type: "response_item", timestamp: "t1", payload: { type: "message", role: "user", content: "hi" } },
			{ type: "response_item", timestamp: "t2", payload: { type: "message", role: "assistant", content: "hello" } },
			{ type: "response_item", timestamp: "t3", payload: { type: "reasoning", content: "not a message, skipped" } },
		]);
		const sessions = listExternalSessions("codex", extHome);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.messages).toEqual([
			{ role: "user", content: "hi", timestamp: "t1" },
			{ role: "assistant", content: "hello", timestamp: "t2" },
		]);
	});

	test("parses Hermes's request-dump body.messages format", () => {
		writeHermesSession("dump1", {
			messages: [
				{ role: "user", content: "question" },
				{ role: "assistant", content: [{ text: "answer" }] },
				{ role: "system", content: "ignored" },
			],
		});
		const sessions = listExternalSessions("hermes", extHome);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.messages).toEqual([
			{ role: "user", content: "question" },
			{ role: "assistant", content: "answer" },
		]);
	});

	test("a session with no readable user/assistant messages is dropped, not a crash", () => {
		writeClaudeSession("empty", [{ type: "summary", message: { role: "user", content: "" } }]);
		expect(listExternalSessions("claude", extHome)).toHaveLength(0);
	});

	test("a malformed line does not hide the rest of a readable transcript", () => {
		const dir = join(extHome, ".claude", "projects", "proj1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "mixed.jsonl"),
			[
				"not json at all {{{",
				JSON.stringify({ type: "user", message: { role: "user", content: "good line" } }),
			].join("\n"),
		);
		const sessions = listExternalSessions("claude", extHome);
		expect(sessions[0]?.messages).toEqual([{ role: "user", content: "good line", timestamp: undefined }]);
	});

	test("no source directory on disk yields an empty list, not a throw", () => {
		expect(listExternalSessions("codex", extHome)).toEqual([]);
	});
});

describe("importExternalSession", () => {
	test("creates a new local session seeded with the foreign transcript", () => {
		writeCodexSession("rollout-abc", [
			{ type: "response_item", timestamp: "t1", payload: { type: "message", role: "user", content: "hello" } },
			{ type: "response_item", timestamp: "t2", payload: { type: "message", role: "assistant", content: "hi" } },
		]);
		const result = importExternalSession("codex", cwd, undefined, extHome);
		expect(result.session.id).toBe("rollout-abc");
		expect(result.alreadyImported).toBe(false);
		const persisted = readSession(result.handle.id, cwd, home);
		expect(persisted.map((m) => ({ type: m.type, content: m.content }))).toEqual([
			{ type: "user", content: "hello" },
			{ type: "assistant", content: "hi" },
		]);
		expect(persisted[0]?.metadata).toMatchObject({
			importedFrom: "codex",
			externalSessionId: "rollout-abc",
			externalTimestamp: "t1",
		});
	});

	test("selector matches by exact id or id prefix", () => {
		writeCodexSession("rollout-aaa", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "a" } },
		]);
		writeCodexSession("rollout-bbb", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "b" } },
		]);
		const byPrefix = importExternalSession("codex", cwd, "rollout-bbb", extHome);
		expect(byPrefix.session.id).toBe("rollout-bbb");
	});

	test("no selector picks the most recently modified session", () => {
		writeCodexSession("older", [{ type: "response_item", payload: { type: "message", role: "user", content: "old" } }]);
		writeCodexSession("newer", [{ type: "response_item", payload: { type: "message", role: "user", content: "new" } }]);
		const older = join(extHome, ".codex", "sessions", "older.jsonl");
		const newer = join(extHome, ".codex", "sessions", "newer.jsonl");
		const past = new Date(Date.now() - 60_000);
		const now = new Date();
		utimesSync(older, past, past);
		utimesSync(newer, now, now);
		const result = importExternalSession("codex", cwd, undefined, extHome);
		expect(result.session.id).toBe("newer");
	});

	test("throws a clear error when no session matches the selector", () => {
		writeCodexSession("rollout-aaa", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "a" } },
		]);
		expect(() => importExternalSession("codex", cwd, "zzz", extHome)).toThrow(/No readable codex session/);
	});

	test("throws a clear error when the source directory does not exist at all", () => {
		expect(() => importExternalSession("hermes", cwd, undefined, extHome)).toThrow(/No readable hermes session/);
	});

	test("refuses to import the same external session twice into this cwd", () => {
		writeCodexSession("rollout-abc", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "hello" } },
		]);
		importExternalSession("codex", cwd, undefined, extHome);
		expect(() => importExternalSession("codex", cwd, undefined, extHome)).toThrow(/already imported/);
	});

	test("the same external session CAN be imported again into a different cwd", () => {
		writeCodexSession("rollout-abc", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "hello" } },
		]);
		const otherCwd = join(root, "other-cwd");
		mkdirSync(otherCwd, { recursive: true });
		importExternalSession("codex", cwd, undefined, extHome);
		const second = importExternalSession("codex", otherCwd, undefined, extHome);
		expect(second.alreadyImported).toBe(false);
	});

	test("deleting an imported session allows re-import and ignores symlinked index sidecar", () => {
		writeCodexSession("rollout-del", [
			{ type: "response_item", payload: { type: "message", role: "user", content: "reimport me" } },
		]);
		const first = importExternalSession("codex", cwd, "rollout-del", extHome);
		expect(() => importExternalSession("codex", cwd, "rollout-del", extHome)).toThrow(/already imported/);
		expect(deleteSession(first.handle.id, cwd)).toBe(true);
		const second = importExternalSession("codex", cwd, "rollout-del", extHome);
		expect(second.handle.id).not.toBe(first.handle.id);

		// Symlinked sidecar must not redirect reads or writes; fallback still detects duplicate
		const dir = projectDir(cwd);
		const sidecar = join(dir, ".external-imports.json");
		const outside = join(root, "outside-sidecar.json");
		writeFileSync(outside, "{}", "utf8");
		rmSync(sidecar, { force: true });
		symlinkSync(outside, sidecar);
		expect(() => importExternalSession("codex", cwd, "rollout-del", extHome)).toThrow(/already imported/);
	});
});

describe("learnExternalTaste", () => {
	test("scans every user message across all sessions of a source and tallies notices", () => {
		writeClaudeSession("s1", [
			{ type: "user", message: { role: "user", content: "never use em dashes" } },
			{ type: "assistant", message: { role: "assistant", content: "ok, noted" } },
		]);
		writeClaudeSession("s2", [{ type: "user", message: { role: "user", content: "just chatting, no preference here" } }]);
		const summary = learnExternalTaste("claude", cwd, extHome);
		expect(summary.sessions).toBe(2);
		expect(summary.messages).toBe(2); // both user messages counted, assistant text excluded
		expect(summary.evidence).toBe(1); // only the em-dash marker yields a notice
		expect(summary.promoted).toBe(1); // explicit_correction promotes on first sight
	});

	test("no sessions for the source yields an all-zero summary, not a throw", () => {
		expect(learnExternalTaste("hermes", cwd, extHome)).toEqual({
			sessions: 0,
			messages: 0,
			evidence: 0,
			promoted: 0,
		});
	});
});
