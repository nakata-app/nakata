// Smoke suite for src/session/store.ts - uncovered seams from existing tests.
//
// Covered elsewhere (smoke-session-continue, smoke-session-order):
//   createSession, appendMessage, readSession (basic), listSessions (ordering).
//
// This suite targets the gaps:
//   - isValidSessionId: UUID v4 validation and path-traversal rejection
//   - encodeCwd / decodeCwd: base64url roundtrip and special characters
//   - rewriteSession: overwrites rather than appends, handles empty list
//   - readSession: corrupt-line tolerance, invalid id returns [], missing file
//   - listSessions: non-uuid filenames ignored, firstUserLine extraction
//
// Hermetic: temp HOME, no network.

import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage as appendSqliteMessage,
	createSession as createSqliteSession,
	forkSessionAt as forkSqliteSessionAt,
	listSessions as listSqliteSessions,
	readSession as readSqliteSession,
} from "../src/session/sqlite-store.ts";
import {
	appendMessage,
	createSession,
	decodeCwd,
	encodeCwd,
	forkSessionAt,
	isValidSessionId,
	listSessions,
	projectDir,
	readSession,
	rewriteSession,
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
	const home = mkdtempSync(join(tmpdir(), "svelka-store-"));
	try {
		// ------------------------------------------------------------------
		// isValidSessionId
		// ------------------------------------------------------------------

		// UUID with version=4 and variant nibble 'a' (valid)
		check(
			"isValidSessionId: valid uuid v4 with variant a",
			isValidSessionId("550e8400-e29b-4d01-a716-446655440000") === true,
		);

		// UUID with version=4 and variant nibble '9' (valid)
		check(
			"isValidSessionId: valid uuid v4 with variant 9",
			isValidSessionId("550e8400-e29b-4d01-9716-446655440000") === true,
		);

		// Well-formed UUID v4 (version=4, variant=8)
		check(
			"isValidSessionId: well-formed v4 uuid",
			isValidSessionId("f47ac10b-58cc-4372-a567-0e02b2c3d479") === true,
		);

		// Path traversal attempt: must reject
		check(
			"isValidSessionId: rejects ../traversal",
			isValidSessionId("../etc/passwd") === false,
		);

		// Empty string
		check(
			"isValidSessionId: rejects empty string",
			isValidSessionId("") === false,
		);

		// Too short
		check(
			"isValidSessionId: rejects truncated uuid",
			isValidSessionId("550e8400-e29b-4372") === false,
		);

		// Version digit must be 4
		check(
			"isValidSessionId: rejects version-3 uuid",
			isValidSessionId("550e8400-e29b-3372-a567-0e02b2c3d479") === false,
		);

		// Variant nibble must be [89ab]
		check(
			"isValidSessionId: rejects variant nibble c",
			isValidSessionId("550e8400-e29b-4372-c567-0e02b2c3d479") === false,
		);

		// Upper-case hex accepted (regex uses /i flag)
		check(
			"isValidSessionId: accepts upper-case hex",
			isValidSessionId("F47AC10B-58CC-4372-A567-0E02B2C3D479") === true,
		);

		// ------------------------------------------------------------------
		// encodeCwd / decodeCwd
		// ------------------------------------------------------------------

		const cases: string[] = [
			"/home/user/my project",  // space
			"/Users/alice/Projects/svelka-vbe",  // typical unix path
			"C:\\Users\\bob\\Documents",  // Windows-style path
			"/tmp/a+b=c/d/e",  // chars that need base64url escaping
			"/",  // root
			"/very/deep/path/with/many/components/here/andmore",  // long
		];

		for (const cwd of cases) {
			const encoded = encodeCwd(cwd);
			// No padding chars
			check(
				`encodeCwd no padding for: ${cwd.slice(0, 30)}`,
				!encoded.includes("="),
			);
			// No + or / (base64url uses - and _)
			check(
				`encodeCwd no +/ for: ${cwd.slice(0, 30)}`,
				!encoded.includes("+") && !encoded.includes("/"),
			);
			// Roundtrip
			check(
				`decodeCwd roundtrip for: ${cwd.slice(0, 30)}`,
				decodeCwd(encoded) === cwd,
			);
		}

		// ------------------------------------------------------------------
		// rewriteSession: overwrites, does not append
		// ------------------------------------------------------------------

		const cwd = "/tmp/test-rewrite-project";
		const sess = createSession(cwd, home);
		appendMessage(sess, { type: "user", content: "original message 1" });
		appendMessage(sess, { type: "user", content: "original message 2" });

		const before = readSession(sess.id, cwd, home);
		check("rewrite: 2 messages before rewrite", before.length === 2);

		// Rewrite with a single message
		rewriteSession(sess, [{ type: "assistant", content: "compacted" }]);

		const after = readSession(sess.id, cwd, home);
		check("rewriteSession: exactly 1 message after rewrite", after.length === 1);
		check("rewriteSession: correct content", after[0]!.content === "compacted");
		check("rewriteSession: timestamp added", typeof after[0]!.timestamp === "string");

		// Rewrite with empty list produces an empty file (readSession returns [])
		rewriteSession(sess, []);
		const afterEmpty = readSession(sess.id, cwd, home);
		check("rewriteSession: empty list yields no messages", afterEmpty.length === 0);

		// ------------------------------------------------------------------
		// readSession: invalid id returns [] immediately
		// ------------------------------------------------------------------

		check(
			"readSession: invalid id returns []",
			readSession("not-a-uuid", cwd, home).length === 0,
		);

		check(
			"readSession: path traversal id returns []",
			readSession("../../etc/passwd", cwd, home).length === 0,
		);

		// ------------------------------------------------------------------
		// readSession: corrupt / partial lines are skipped silently
		// ------------------------------------------------------------------

		const corruptCwd = "/tmp/corrupt-session-project";
		const corruptSess = createSession(corruptCwd, home);
		// Write a mix of valid, corrupt, and blank lines directly
		const validLine1 = JSON.stringify({
			type: "user",
			content: "line one",
			timestamp: "2024-01-01T00:00:00.000Z",
		});
		const validLine2 = JSON.stringify({
			type: "assistant",
			content: "line two",
			timestamp: "2024-01-01T00:00:01.000Z",
		});
		const corruptContent = `${[
			validLine1,
			"{invalid json <<<",
			"",
			validLine2,
			'{"no_type_field": true, "timestamp": "x"}',
			'{"type": "user", "content": "ok", "timestamp": "2024-01-01T00:00:02.000Z"}',
		].join("\n")}\n`;
		writeFileSync(corruptSess.path, corruptContent, "utf8");

		const parsed = readSession(corruptSess.id, corruptCwd, home);
		check("readSession: skips corrupt JSON line", parsed.length === 3);
		check("readSession: first valid line preserved", parsed[0]!.content === "line one");
		check("readSession: last valid line preserved", parsed[2]!.content === "ok");

		// ------------------------------------------------------------------
		// listSessions: non-uuid filenames are ignored
		// ------------------------------------------------------------------

		const listCwd = "/tmp/list-sessions-project";
		const dir = projectDir(listCwd, home);
		mkdirSync(dir, { recursive: true });

		// Plant a non-uuid file in the directory
		writeFileSync(
			join(dir, "not-a-uuid.jsonl"),
			`${JSON.stringify({ type: "user", content: "rogue", timestamp: "x" })}\n`,
			"utf8",
		);
		// Plant a file with an invalid name (no uuid format)
		writeFileSync(join(dir, "README.txt"), "ignore me", "utf8");

		// Create one real session
		const realSess = createSession(listCwd, home);
		appendMessage(realSess, { type: "user", content: "the real one" });

		const listResult = listSessions(listCwd, home);
		check(
			"listSessions: non-uuid files excluded, only real session listed",
			listResult.length === 1,
		);
		check(
			"listSessions: real session id matches",
			listResult[0]!.id === realSess.id,
		);

		// ------------------------------------------------------------------
		// listSessions: firstUserLine extracted
		// ------------------------------------------------------------------

		check(
			"listSessions: firstUserLine is set for real session",
			listResult[0]!.firstUserLine !== undefined,
		);

		const parsed2 = JSON.parse(listResult[0]!.firstUserLine!);
		check(
			"listSessions: firstUserLine parses to user message",
			parsed2.type === "user" && parsed2.content === "the real one",
		);

		// ------------------------------------------------------------------
		// listSessions: empty/missing dir returns []
		// ------------------------------------------------------------------

		const emptyList = listSessions("/nonexistent/cwd/path", home);
		check("listSessions: missing dir returns []", emptyList.length === 0);

		// ------------------------------------------------------------------
		// forkSessionAt: branch without mutating the source
		// ------------------------------------------------------------------
		const source = createSession(listCwd, home);
		appendMessage(source, { type: "user", content: "first" });
		appendMessage(source, { type: "assistant", content: "answer" });
		appendMessage(
			source,
			{ type: "user", content: "second" },
			{ traceId: "branch-metadata" },
		);
		appendMessage(source, { type: "assistant", content: "later answer" });
		const branch = forkSessionAt(source.id, 2, listCwd, home);
		const sourceMessages = readSession(source.id, listCwd, home);
		const branchMessages = readSession(branch.id, listCwd, home);
		check(
			"forkSessionAt: source keeps its full timeline",
			sourceMessages.length === 4,
		);
		check(
			"forkSessionAt: branch contains messages through selected user turn",
			branchMessages.length === 3 && branchMessages[2]?.type === "user",
		);
		check(
			"forkSessionAt: branch preserves message metadata",
			branchMessages[2]?.metadata?.traceId === "branch-metadata",
		);
		check(
			"forkSessionAt: branch transcript remains owner-only",
			(statSync(branch.path).mode & 0o777) === 0o600,
		);

		// ------------------------------------------------------------------
		// SQLite fork parity: metadata, listing summary, cwd isolation
		// ------------------------------------------------------------------
		const sqliteCwd = "/workspace/sqlite-project";
		const sqliteSource = createSqliteSession(sqliteCwd, home);
		appendSqliteMessage(
			sqliteSource,
			{ type: "user", content: "sqlite first" },
			{ traceId: "sqlite-metadata" },
		);
		appendSqliteMessage(sqliteSource, {
			type: "assistant",
			content: "sqlite answer",
		});
		const sqliteBranch = forkSqliteSessionAt(
			sqliteSource.id,
			1,
			sqliteCwd,
			home,
		);
		const sqliteBranchMessages = readSqliteSession(
			sqliteBranch.id,
			sqliteCwd,
			home,
		);
		check(
			"SQLite forkSessionAt: branch preserves message metadata",
			sqliteBranchMessages[0]?.metadata?.traceId === "sqlite-metadata",
		);
		const sqliteEntry = listSqliteSessions(sqliteCwd, home).find(
			(entry) => entry.id === sqliteBranch.id,
		);
		check(
			"SQLite forkSessionAt: branch listing keeps first user summary",
			sqliteEntry?.firstUserLine === "sqlite first",
		);
		let rejectedCrossProject = false;
		try {
			forkSqliteSessionAt(
				sqliteSource.id,
				0,
				"/workspace/other-project",
				home,
			);
		} catch {
			rejectedCrossProject = true;
		}
		check(
			"SQLite forkSessionAt: rejects a source from another cwd",
			rejectedCrossProject,
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	console.error(`\nsmoke-session-store: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
