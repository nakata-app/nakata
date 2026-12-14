// Smoke test for /rewind and /stats (no provider / no network).
// Exercises edge cases: empty session, invalid arg, backup creation, correct
// truncation point, and the cross-session aggregate.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { rewindCommand } from "../src/commands/builtin/rewind.ts";
import { statsCommand } from "../src/commands/builtin/stats.ts";
import type { CommandContext } from "../src/commands/types.ts";
import {
	appendMessage,
	createSession,
	projectDir,
	readSession,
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

function ctx(cwd: string, sessionId: string): CommandContext {
	return {
		cwd,
		sessionId,
		sessionPath: "",
		model: "deepseek-v4-pro",
		settings: {},
		toolNames: [],
		commands: [],
	};
}

async function main(): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-rw-"));

	// ── 1. /rewind on an empty session ──────────────────────────────────────────
	console.error("[1] /rewind empty");
	{
		const h = createSession(cwd);
		const r = await rewindCommand.execute({ args: [], raw: "/rewind" }, ctx(cwd, h.id));
		check("empty session → nothing to rewind", /nothing to rewind/i.test(r.content));
	}

	// ── 2. /rewind preview changes nothing ──────────────────────────────────────
	console.error("[2] /rewind preview");
	const h = createSession(cwd);
	appendMessage(h, { type: "user", content: "first question" });
	appendMessage(h, { type: "assistant", content: "first answer" });
	appendMessage(h, { type: "user", content: "second question" });
	appendMessage(h, { type: "assistant", content: "second answer" });
	{
		const before = readSession(h.id, cwd).length;
		const r = await rewindCommand.execute({ args: [], raw: "/rewind" }, ctx(cwd, h.id));
		const after = readSession(h.id, cwd).length;
		check("preview lists 2 turns", /1\. first question/.test(r.content) && /2\. second question/.test(r.content));
		check("preview touches nothing", before === 4 && after === 4);
	}

	// ── 3. /rewind invalid args ─────────────────────────────────────────────────
	console.error("[3] /rewind invalid");
	{
		const r1 = await rewindCommand.execute({ args: ["99"], raw: "/rewind 99" }, ctx(cwd, h.id));
		check("out-of-range → isError", r1.isError === true && /1\.\.2/.test(r1.content));
		const r2 = await rewindCommand.execute({ args: ["abc"], raw: "/rewind abc" }, ctx(cwd, h.id));
		check("non-numeric → isError", r2.isError === true);
		const r3 = await rewindCommand.execute({ args: ["0"], raw: "/rewind 0" }, ctx(cwd, h.id));
		check("zero → isError", r3.isError === true);
		check("invalid args did not truncate", readSession(h.id, cwd).length === 4);
	}

	// ── 4. /rewind 2 truncates at turn 2 and backs up ───────────────────────────
	console.error("[4] /rewind 2");
	{
		const r = await rewindCommand.execute({ args: ["2"], raw: "/rewind 2" }, ctx(cwd, h.id));
		const kept = readSession(h.id, cwd);
		check("kept only first turn (user+assistant)", kept.length === 2);
		check("kept content is the first turn", kept[0].type === "user" && (kept[0] as { content: string }).content === "first question");
		check("removed second question", !kept.some((m) => (m as { content?: string }).content === "second question"));
		check("reports backup path", /backup:/i.test(r.content));
		const backup = `${h.path}.rewind.bak`;
		check("backup file exists", existsSync(backup));
		check("backup holds the full pre-rewind history", readFileSync(backup, "utf8").includes("second question"));
	}

	// ── 5. /rewind 1 wipes the whole history ────────────────────────────────────
	console.error("[5] /rewind 1");
	{
		const r = await rewindCommand.execute({ args: ["1"], raw: "/rewind 1" }, ctx(cwd, h.id));
		check("rewind to turn 1 empties history", readSession(h.id, cwd).length === 0);
		check("reports removed count", /removed 2 messages/i.test(r.content));
	}

	// ── 6. /stats aggregate ─────────────────────────────────────────────────────
	console.error("[6] /stats");
	{
		// fresh dir so the count is deterministic
		const cwd2 = mkdtempSync(join(tmpdir(), "svelka-st-"));
		const empty = await statsCommand.execute({ args: [], raw: "/stats" }, ctx(cwd2, "none"));
		check("no sessions → honest message", /no sessions/i.test(empty.content));

		const a = createSession(cwd2);
		appendMessage(a, { type: "user", content: "q1" });
		appendMessage(a, { type: "assistant", content: "a1" });
		const b = createSession(cwd2);
		appendMessage(b, { type: "user", content: "q2" });
		appendMessage(b, { type: "assistant", content: "a2" });
		appendMessage(b, { type: "tool_result", toolCallId: "t1", toolName: "Bash", content: "ok" });

		const r = await statsCommand.execute({ args: [], raw: "/stats" }, ctx(cwd2, "none"));
		check("counts 2 sessions", /sessions:\s+2/.test(r.content));
		check("counts 3 messages user-side", /user 2/.test(r.content));
		check("counts 1 tool message", /tool 1/.test(r.content));
		check("no metered usage yet honest", /no metered provider usage/i.test(r.content));
		check("stats includes global activity details", /Global token activity/.test(r.content) && /longest task:/.test(r.content));
		rmSync(projectDir(cwd2, homedir()), { recursive: true, force: true });
		rmSync(cwd2, { recursive: true, force: true });
	}

	// cleanup
	rmSync(projectDir(cwd, homedir()), { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });

	console.error(`\n${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main();
