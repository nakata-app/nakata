#!/usr/bin/env bun

// Hermetic smoke for src/session/closed-digest.ts (no network).
// Pure helpers + a temp-home listClosedSessionDigests round-trip.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clipText,
	digestMessages,
	extractMessageText,
	formatClosedSessionsCard,
	isConnectionDropError,
	listClosedSessionDigests,
	type SessionDigest,
} from "../src/session/closed-digest.ts";
import type { ConversationMessage } from "../src/types/core.ts";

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

const user = (c: string): ConversationMessage => ({ type: "user", content: c });
const asst = (c: string): ConversationMessage => ({
	type: "assistant",
	content: c,
});

// ── extractMessageText / clipText ───────────────────────────────────────────
check("extract string", extractMessageText("hello") === "hello");
check(
	"extract blocks",
	extractMessageText([{ type: "text", text: "a" }, { type: "text", text: "b" }]) ===
		"a b",
);
check("clip short unchanged", clipText("hi", 10) === "hi");
check(
	"clip long",
	clipText("x".repeat(50), 10) === `${"x".repeat(7)}...`,
);

// ── digestMessages ──────────────────────────────────────────────────────────
{
	const d = digestMessages([
		user("FIRST"),
		asst("ok"),
		user("LAST"),
		asst("done"),
	]);
	check("digest firstUser", d.firstUser === "FIRST");
	check("digest lastUser", d.lastUser === "LAST");
	check("digest lastAssistant", d.lastAssistant === "done");
	check("digest userCount", d.userCount === 2);
	check("digest messageCount", d.messageCount === 4);
}
check(
	"digest skips empty assistant",
	digestMessages([user("u"), asst(""), asst("real")]).lastAssistant === "real",
);
check("digest empty", digestMessages([]).userCount === 0);

// ── isConnectionDropError ───────────────────────────────────────────────────
check("ECONNRESET", isConnectionDropError(new Error("read ECONNRESET")));
check("fetch failed", isConnectionDropError("TypeError: fetch failed"));
check("socket hang up", isConnectionDropError(new Error("socket hang up")));
check("502", isConnectionDropError(new Error("HTTP 502 Bad Gateway")));
check(
	"not connection: model 402",
	!isConnectionDropError(new Error("402 Insufficient Balance")),
);
check(
	"not connection: bare interrupted",
	!isConnectionDropError(new Error("Interrupted by user")),
);
check(
	"connection+aborted still drop",
	isConnectionDropError(new Error("connection aborted by peer")),
);

// ── formatClosedSessionsCard ────────────────────────────────────────────────
{
	const digests: SessionDigest[] = [
		{
			id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			mtimeMs: Date.parse("2026-07-15T10:00:00Z"),
			messageCount: 4,
			userCount: 2,
			firstUser: "selam",
			lastUser: "devam et",
			lastAssistant: "tamam",
		},
	];
	const card = formatClosedSessionsCard(digests, "REASON");
	check("card has reason", card.includes("REASON"));
	check("card has resume id prefix", card.includes("/resume aaaaaaaa"));
	check("card has first", card.includes("first: selam"));
	check("card has reply", card.includes("reply: tamam"));
	check(
		"empty digests honest",
		formatClosedSessionsCard([]).includes("no prior sessions"),
	);
}

// ── listClosedSessionDigests (temp home) ────────────────────────────────────
{
	const home = join(
		tmpdir(),
		`svelka-closed-digest-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	const cwd = "/tmp/svelka-digest-proj";
	// projectDir uses base64url of cwd under ~/.svelka/projects
	const { encodeCwd } = require("../src/session/jsonl-store.ts") as {
		encodeCwd: (c: string) => string;
	};
	const dir = join(home, ".svelka", "projects", encodeCwd(cwd));
	mkdirSync(dir, { recursive: true });

	// UUID v4 shape required by isValidSessionId (version nibble 4, variant 8-b).
	const idOld = "a1111111-1111-4111-8111-111111111111";
	const idNew = "a2222222-2222-4222-8222-222222222222";
	const idLive = "a3333333-3333-4333-8333-333333333333";
	const idEmpty = "a4444444-4444-4444-8444-444444444444";

	const write = (
		id: string,
		msgs: ConversationMessage[],
		mtimeSkewMs: number,
	) => {
		const path = join(dir, `${id}.jsonl`);
		const body = msgs
			.map((m) =>
				JSON.stringify({
					...m,
					timestamp: new Date(1_700_000_000_000 + mtimeSkewMs).toISOString(),
				}),
			)
			.join("\n");
		writeFileSync(path, `${body}\n`);
		// bump mtime via utimes is awkward; sort is by stat mtime — write order
		// with tiny delays is flaky. Instead set mtime with touch via bun.
		const { utimesSync } = require("node:fs") as typeof import("node:fs");
		const t = new Date(Date.now() + mtimeSkewMs);
		utimesSync(path, t, t);
	};

	write(idOld, [user("old first"), asst("old reply"), user("old last")], -20_000);
	write(idNew, [user("new first"), asst("new reply")], -10_000);
	write(idLive, [user("live")], -5_000);
	write(idEmpty, [], -1_000);

	const digests = listClosedSessionDigests(cwd, {
		excludeId: idLive,
		limit: 2,
		home,
		minUserMessages: 1,
	});
	check("excludes live session", !digests.some((d) => d.id === idLive));
	check("returns 2 digests", digests.length === 2);
	check("most recent first", digests[0]?.id === idNew);
	check("second is older real session", digests[1]?.id === idOld);
	check("new digest lastAssistant", digests[0]?.lastAssistant === "new reply");

	try {
		rmSync(home, { recursive: true, force: true });
	} catch {
		/* best-effort cleanup */
	}
}

console.error(`\nsmoke-closed-digest: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
