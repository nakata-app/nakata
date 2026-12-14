#!/usr/bin/env bun

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyResumeHistoryExpansion } from "../src/commands/builtin/resume.ts";
import {
	appendMessage,
	createSession,
	readSessionHistoryPage,
} from "../src/session/store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-resume-history-expansion-"));
const cwd = join(home, "project");

try {
	const session = createSession(cwd, home);
	for (let i = 0; i < 7; i += 1) {
		appendMessage(session, {
			type: i % 2 === 0 ? "user" : "assistant",
			content: `message-${i}`,
		});
	}

	const initial = readSessionHistoryPage(session.id, cwd, home, 3);
	const expanded = readSessionHistoryPage(
		session.id,
		cwd,
		home,
		3,
		initial.startIndex,
	);
	const repeated = readSessionHistoryPage(
		session.id,
		cwd,
		home,
		3,
		expanded.startIndex,
	);
	const initialTexts = initial.messages.map((m) => m.content);
	const expandedTexts = expanded.messages.map((m) => m.content);
	const repeatedTexts = repeated.messages.map((m) => m.content);
	const all = [...repeatedTexts, ...expandedTexts, ...initialTexts];
	const unique = new Set(all);
	const passed =
		verifyResumeHistoryExpansion(session.id, cwd, home, 3) &&
		initialTexts.join(",") === "message-4,message-5,message-6" &&
		expanded.hasOlder &&
		expandedTexts.join(",") === "message-1,message-2,message-3" &&
		repeatedTexts.join(",") === "message-0" &&
		!repeated.hasOlder &&
		all.join(",") === "message-0,message-1,message-2,message-3,message-4,message-5,message-6" &&
		unique.size === all.length;

	console.error(
		`${passed ? "PASS" : "FAIL"} check:resume-history-expansion ` +
		`initial=[${initialTexts.join(",")}] expanded=[${expandedTexts.join(",")}] ` +
		`repeated=[${repeatedTexts.join(",")}] hasOlder=${repeated.hasOlder}`,
	);
	process.exit(passed ? 0 : 1);
} finally {
	rmSync(home, { recursive: true, force: true });
}
