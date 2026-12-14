// Smoke test for the session-continuation mechanic that headless --continue /
// --resume rely on: building a SessionHandle for an EXISTING session id must
// APPEND to that file (not overwrite it), and listSessions must surface the most
// recent session first. Hermetic: a temp HOME, no network. (The argv/flag
// parsing in resolveSessionStart is covered by the live test; this guards the
// store-level invariant that a regression there would silently corrupt.)

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	listSessions,
	projectDir,
	readSession,
	resolveSessionPath,
} from "../src/session/store.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function main(): void {
	const home = mkdtempSync(join(tmpdir(), "svelka-sess-"));
	const cwd = "/tmp/some-project";
	try {
		// First run: create a session and write a user + assistant turn.
		const s1 = createSession(cwd, home);
		appendMessage(s1, { type: "user", content: "my number is 42" });
		appendMessage(s1, { type: "assistant", content: "noted: 42" });

		const afterFirst = readSession(s1.id, cwd, home);
		check("first run persisted 2 messages", afterFirst.length === 2);

		// listSessions surfaces it; most-recent-first ordering holds. Pin s1's
		// mtime far in the past (epoch+1000s) so s2 is UNAMBIGUOUSLY newer, two
		// files written in the same millisecond would otherwise tie and make the
		// ordering assertion flaky.
		const s2 = createSession(cwd, home);
		appendMessage(s2, { type: "user", content: "newer session" });
		utimesSync(s1.path, 1000, 1000);
		const list = listSessions(cwd, home);
		check("listSessions finds both", list.length === 2);
		check("most-recent session is first", list[0]!.id === s2.id);

		// "continue" mechanic: build a handle for an EXISTING id and append, must
		// extend, not overwrite. (resolveSessionPath gives the same path the live
		// resolveSessionStart uses.)
		const handle = { id: s1.id, path: resolveSessionPath(cwd, s1.id, home) };
		check("rebuilt handle path matches", handle.path === s1.path);
		appendMessage(handle, { type: "user", content: "and 13" });

		const afterContinue = readSession(s1.id, cwd, home);
		check("continue APPENDED (now 3, not overwritten to 1)", afterContinue.length === 3);
		check("earliest message survived", afterContinue[0]!.content === "my number is 42");
		check("appended message is last", afterContinue[2]!.content === "and 13");
		check("other session untouched", readSession(s2.id, cwd, home).length === 1);

		// ── listSessions robustness: the project dir is shared with the user's
		// filesystem, so a foreign or corrupt file must never crash /resume or
		// pollute the list, and firstUserLine must find the FIRST user line.
		const dir = projectDir(cwd, home);
		// A session whose first line is an assistant turn, then a user turn: the
		// preview must surface the user line, not the assistant line above it.
		const s3 = createSession(cwd, home);
		appendMessage(s3, { type: "assistant", content: "I speak first" });
		appendMessage(s3, { type: "user", content: "real first user" });
		// A session with no user message at all.
		const s4 = createSession(cwd, home);
		appendMessage(s4, { type: "assistant", content: "only assistant" });
		// A foreign file (non-UUID name) and a valid-UUID file with corrupt content.
		writeFileSync(join(dir, "not-a-uuid.jsonl"), '{"type":"user","content":"x"}\n', "utf8");
		const corruptId = "11111111-1111-4111-8111-111111111111";
		writeFileSync(join(dir, `${corruptId}.jsonl`), "this is not json\n{bad", "utf8");
		writeFileSync(join(dir, "readme.txt"), "ignored", "utf8");

		const r = listSessions(cwd, home);
		const byId = (id: string) => r.find((e) => e.id === id);
		const s3Line = byId(s3.id)?.firstUserLine;
		check(
			"firstUserLine is the first USER line, not the preceding assistant line",
			typeof s3Line === "string" && JSON.parse(s3Line).type === "user" && JSON.parse(s3Line).content === "real first user",
		);
		check("a session with no user message has firstUserLine undefined", byId(s4.id) !== undefined && byId(s4.id)!.firstUserLine === undefined);
		check("a non-UUID filename is skipped (foreign file in the dir)", !r.some((e) => e.id === "not-a-uuid"));
		check(
			"a valid-UUID file with corrupt content is still listed, firstUserLine undefined (no crash)",
			byId(corruptId) !== undefined && byId(corruptId)!.firstUserLine === undefined,
		);
		check("listSessions for a cwd with no project dir returns []", listSessions("/tmp/svelka-never-used-project-zzz", home).length === 0);

		// ── readSession resilience: it is the parse twin of the write path and must
		// survive a corrupt transcript and reject a hostile id. The id guard runs
		// BEFORE any disk access, so a path-traversal id can never read a file.
		check("readSession rejects an invalid (path-traversal) id with no disk access", readSession("../etc/passwd", cwd, home).length === 0);
		check("readSession of a missing file returns []", readSession("99999999-9999-4999-8999-999999999999", cwd, home).length === 0);
		const corruptReadId = "22222222-2222-4222-8222-222222222222";
		writeFileSync(
			join(projectDir(cwd, home), `${corruptReadId}.jsonl`),
			[
				'{"type":"user","content":"good1","timestamp":"2020-01-01T00:00:00Z"}',
				"",
				"   ",
				"not json at all",
				'{"type":"user","content":"no-timestamp"}',
				'{"foo":"bar","timestamp":"x"}',
				'{"type":"assistant","content":"good2","timestamp":"2020-01-01T00:00:01Z"}',
				"{partial-truncated-line",
			].join("\n"),
			"utf8",
		);
		const recovered = readSession(corruptReadId, cwd, home);
		check(
			"readSession keeps only well-formed type+timestamp lines, skipping blank/corrupt/incomplete",
			recovered.length === 2 && recovered[0]!.content === "good1" && recovered[1]!.content === "good2",
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	console.error(`\nsmoke-session-continue: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
