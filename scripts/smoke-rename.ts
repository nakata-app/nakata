// Smoke test for /rename + session metadata sidecar (no provider / no network).
// Edge cases: no-name read, set, clamp/whitespace, clear, resume shows the name,
// corrupt meta file tolerated.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { renameCommand } from "../src/commands/builtin/rename.ts";
import { resumeCommand } from "../src/commands/builtin/resume.ts";
import type { CommandContext } from "../src/commands/types.ts";
import { loadSessionMeta, setSessionTitle } from "../src/session/meta.ts";
import {
	appendMessage,
	createSession,
	projectDir,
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
	const cwd = mkdtempSync(join(tmpdir(), "svelka-rn-"));
	const h = createSession(cwd);
	appendMessage(h, { type: "user", content: "hello there" });

	// ── 1. no name yet ──────────────────────────────────────────────────────────
	console.error("[1] read when unset");
	{
		const metaPath = resolveSessionPath(cwd, h.id).replace(
			/\.jsonl$/,
			".meta.json",
		);
		const metaBefore = readFileSync(metaPath, "utf8");
		const r = await renameCommand.execute({ args: [], raw: "/rename" }, ctx(cwd, h.id));
		check("reports no name", /no name/i.test(r.content));
		check(
			"reading the name does not mutate sequence metadata",
			readFileSync(metaPath, "utf8") === metaBefore,
		);
	}

	// ── 2. set a name ───────────────────────────────────────────────────────────
	console.error("[2] set");
	{
		const r = await renameCommand.execute({ args: ["my", "cool", "session"], raw: "/rename my cool session" }, ctx(cwd, h.id));
		check("confirms new name", /renamed to: my cool session/.test(r.content));
		check("persisted to sidecar", loadSessionMeta(cwd, h.id).title === "my cool session");
	}

	// ── 3. read back the set name ───────────────────────────────────────────────
	console.error("[3] read when set");
	{
		const r = await renameCommand.execute({ args: [], raw: "/rename" }, ctx(cwd, h.id));
		check("reports current name", /current session name: my cool session/i.test(r.content));
	}

	// ── 4. whitespace collapse + length clamp ───────────────────────────────────
	console.error("[4] clamp");
	{
		setSessionTitle(cwd, h.id, "   spaced   out   name   ");
		check("whitespace collapsed", loadSessionMeta(cwd, h.id).title === "spaced out name");
		const long = "x".repeat(200);
		const saved = setSessionTitle(cwd, h.id, long);
		check("clamped to 80 chars", saved?.length === 80);
	}

	// ── 5. clear with empty string + via /rename --clear ────────────────────────
	console.error("[5] clear");
	{
		setSessionTitle(cwd, h.id, "");
		check("title cleared (api)", loadSessionMeta(cwd, h.id).title === undefined);
		setSessionTitle(cwd, h.id, "to be cleared");
		const r = await renameCommand.execute({ args: ["--clear"], raw: "/rename --clear" }, ctx(cwd, h.id));
		check("--clear reports cleared", /cleared/i.test(r.content));
		check("title cleared (command)", loadSessionMeta(cwd, h.id).title === undefined);
	}

	// ── 6. resume shows the name over the preview ───────────────────────────────
	console.error("[6] resume integration");
	{
		setSessionTitle(cwd, h.id, "named-for-resume");
		const r = await resumeCommand.execute({ args: [], raw: "/resume" }, ctx(cwd, h.id));
		check("resume shows the name", r.content.includes("named-for-resume"));
		check("resume does not fall back to preview", !r.content.includes("hello there"));
	}

	// ── 7. corrupt meta file tolerated ──────────────────────────────────────────
	console.error("[7] corrupt meta");
	{
		const metaPath = resolveSessionPath(cwd, h.id).replace(/\.jsonl$/, ".meta.json");
		writeFileSync(metaPath, "{not json", "utf8");
		check("corrupt meta → empty, no throw", loadSessionMeta(cwd, h.id).title === undefined);
	}

	rmSync(projectDir(cwd, homedir()), { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });

	console.error(`\n${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main();
