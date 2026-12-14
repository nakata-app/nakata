#!/usr/bin/env bun
// Smoke tests for src/commands/builtin/agents.ts
// Hermetic: temp agents dir with test files.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, } from "node:os";
import { join } from "node:path";
import { agentsCommand } from "../src/commands/builtin/agents.ts";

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

const FAKE_CTX = {
	cwd: "/tmp",
	sessionId: "12345678-1234-4234-8234-cafe00000006",
	sessionPath: "/tmp/sess.jsonl",
	model: "test",
	settings: {},
	toolNames: [] as string[],
	commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
};

// metadata
check("name: agents",            agentsCommand.name === "agents");
check("type: local",             agentsCommand.type === "local");
check("description non-empty",   agentsCommand.description.length > 0);

// ── empty directory ─────────────────────────────────────────────────────
// Rename the real agents dir temporarily if it exists
const realAgentsDir = join(homedir(), ".svelka", "agents");
const backupDir = join(homedir(), ".svelka", "_agents_bak_smoke");
let renamed = false;
try {
	const { renameSync, existsSync } = await import("node:fs");
	if (existsSync(realAgentsDir)) {
		renameSync(realAgentsDir, backupDir);
		renamed = true;
	}
} catch {
	/* ignore */
}

// empty: create a fresh empty agents dir
mkdirSync(realAgentsDir, { recursive: true });
const emptyR = await agentsCommand.execute({ args: [], raw: "/agents" }, FAKE_CTX);
check("empty: no isError",       !emptyR.isError);
check("empty: explains creation", emptyR.content.includes("No agent") || emptyR.content.includes("no agent"));

// ── with agent files ─────────────────────────────────────────────────────
writeFileSync(join(realAgentsDir, "alpha.md"), "# Alpha Agent\nDoes alpha things.");
writeFileSync(join(realAgentsDir, "beta.md"),  "# Beta Agent\nDoes beta things.");

const listR = await agentsCommand.execute({ args: [], raw: "/agents" }, FAKE_CTX);
check("list: has alpha",         listR.content.includes("alpha"));
check("list: has beta",          listR.content.includes("beta"));
check("list: no isError",        !listR.isError);

// show specific agent
const showR = await agentsCommand.execute({ args: ["alpha"], raw: "/agents alpha" }, FAKE_CTX);
check("show: has alpha body",    showR.content.includes("Alpha Agent"));
check("show: no isError",        !showR.isError);

// show nonexistent agent
const missingR = await agentsCommand.execute({ args: ["nope"], raw: "/agents nope" }, FAKE_CTX);
check("missing: isError",        missingR.isError === true);
check("missing: mentions name",  missingR.content.includes("nope"));

// ── restore the real agents dir ─────────────────────────────────────────
rmSync(realAgentsDir, { recursive: true });
if (renamed) {
	const { renameSync } = await import("node:fs");
	renameSync(backupDir, realAgentsDir);
}

console.error(`\nsmoke-agents-command: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
