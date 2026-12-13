#!/usr/bin/env bun
// Smoke test: agent registry + loader (src/agents/).
// Hermetic: temp dirs for user/project/local scopes, no network.
// Tests: frontmatter parsing, scope cascade, registry operations, per-agent memory.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadAgentDefinitions,
	parseAgentFile,
	readAgentMemory,
} from "../src/agents/loader.ts";
import { AgentRegistry } from "../src/agents/registry.ts";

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

const tmp = mkdtempSync(join(tmpdir(), "svelka-test-agents-"));
process.on("exit", () => {
	try {
		rmSync(tmp, { recursive: true, force: true });
	} catch {
		/* ok */
	}
});

function agentsDir(...parts: string[]): string {
	const d = join(tmp, ...parts);
	mkdirSync(d, { recursive: true });
	return d;
}

function writeAgent(dir: string, name: string, content: string): string {
	const p = join(dir, `${name}.md`);
	writeFileSync(p, content);
	return p;
}

const userAgentDir = agentsDir("user", ".svelka", "agents");

async function main(): Promise<void> {
	// ── parseAgentFile: valid frontmatter ────────────────────────────────────
	writeAgent(
		userAgentDir,
		"explorer",
		[
			"---",
			"name: explorer",
			"description: explores the file system",
			"model: claude-sonnet-4-20250514",
			"tools: Read,Grep,Bash",
			"disallowedTools: Write,Edit",
			"permissionMode: plan",
			"isolation: inline",
			"maxTurns: 15",
			"---",
			"# Explorer Agent",
			"",
			"You are an explorer. Navigate and report.",
			"Do not modify files.",
		].join("\n"),
	);
	const defPath = join(userAgentDir, "explorer.md");
	const def = parseAgentFile(defPath, "user");
	check("parseAgentFile returns non-null for valid frontmatter", def !== null);
	if (def) {
		check("parse: name", def.name === "explorer");
		check("parse: description", def.description === "explores the file system");
		check("parse: model", def.model === "claude-sonnet-4-20250514");
		check(
			"parse: tools",
			JSON.stringify(def.tools) === JSON.stringify(["Read", "Grep", "Bash"]),
		);
		check(
			"parse: disallowedTools",
			JSON.stringify(def.disallowedTools) === JSON.stringify(["Write", "Edit"]),
		);
		check("parse: permissionMode", def.permissionMode === "plan");
		check("parse: isolation", def.isolation === "inline");
		check("parse: maxTurns", def.maxTurns === 15);
		check("parse: scope", def.scope === "user");
		check(
			"parse: instructions includes body",
			def.instructions.includes("Do not modify files."),
		);
	}

	// ── parseAgentFile: no frontmatter ───────────────────────────────────────
	writeAgent(userAgentDir, "nofront", "# No frontmatter, just markdown");
	const noFront = parseAgentFile(join(userAgentDir, "nofront.md"), "user");
	check("parseAgentFile returns null for no frontmatter", noFront === null);

	// ── parseAgentFile: minimal frontmatter ──────────────────────────────────
	writeAgent(
		userAgentDir,
		"minimal",
		"---\ndescription: just a test\n---\nDo stuff.",
	);
	const minDef = parseAgentFile(join(userAgentDir, "minimal.md"), "user");
	check("minimal: non-null", minDef !== null);
	if (minDef) {
		check("minimal: name derived from filename", minDef.name === "minimal");
		check(
			"minimal: description from yaml",
			minDef.description === "just a test",
		);
		check("minimal: no model override", minDef.model === undefined);
		check("minimal: no tool scoping", minDef.tools === undefined);
		check(
			"minimal: instructions fallback",
			minDef.instructions === "Do stuff.",
		);
	}

	// ── parseAgentFile: background isolation ─────────────────────────────────
	writeAgent(
		userAgentDir,
		"bgworker",
		"---\nisolation: background\n---\nRun in background.",
	);
	const bgDef = parseAgentFile(join(userAgentDir, "bgworker.md"), "user");
	check("background: isolation", bgDef?.isolation === "background");

	// ── parseAgentFile: strange permissionMode ───────────────────────────────
	writeAgent(userAgentDir, "strange", "---\npermissionMode: nope\n---\nX.");
	const strangeDef = parseAgentFile(join(userAgentDir, "strange.md"), "user");
	check(
		"strange permissionMode: falls back to undefined",
		strangeDef?.permissionMode === undefined,
	);

	// ── loadAgentDefinitions: scope cascade ──────────────────────────────────
	// Separate dirs to avoid pollution from parse tests above.
	// User: alpha, beta (lowest priority)
	// Project: beta, gamma (beta overrides user's beta)
	// Local: delta (highest priority)
	const scopeHome = agentsDir("scope-home", ".svelka", "agents");
	const scopeProj = agentsDir("scope-proj", ".svelka", "agents");
	const scopeLocal = agentsDir("scope-proj", ".svelka", "agents.local");
	writeAgent(
		scopeHome,
		"alpha",
		"---\ndescription: user-alpha\n---\n# User alpha",
	);
	writeAgent(
		scopeHome,
		"beta",
		"---\ndescription: user-beta\n---\n# User beta",
	);
	writeAgent(
		scopeProj,
		"beta",
		"---\ndescription: proj-beta\n---\n# Project beta (wins)",
	);
	writeAgent(
		scopeProj,
		"gamma",
		"---\ndescription: proj-gamma\n---\n# Project gamma",
	);
	writeAgent(
		scopeLocal,
		"delta",
		"---\ndescription: local-delta\n---\n# Local delta",
	);

	const loaded = loadAgentDefinitions(
		join(tmp, "scope-proj"),
		join(tmp, "scope-home"),
	);
	check(
		"load: has alpha (user scope)",
		loaded.definitions.some((d) => d.name === "alpha"),
	);
	check(
		"load: proj-beta wins over user-beta",
		loaded.definitions.find((d) => d.name === "beta")?.description ===
			"proj-beta",
	);
	check(
		"load: has gamma (project scope)",
		loaded.definitions.some((d) => d.name === "gamma"),
	);
	check(
		"load: has delta (local scope)",
		loaded.definitions.some((d) => d.name === "delta"),
	);
	check(
		"load: scannedDirs includes all 3 dirs",
		loaded.scannedDirs.length >= 3,
	);

	const names = loaded.definitions.map((d) => d.name).sort();
	check("load: exactly 4 definitions", loaded.definitions.length === 4);
	check(
		"load: sorted by name",
		JSON.stringify(names) ===
			JSON.stringify(["alpha", "beta", "delta", "gamma"]),
	);

	// ── AgentRegistry ────────────────────────────────────────────────────────
	const reg = new AgentRegistry();
	check("registry: empty before load", reg.size === 0);

	reg.load(join(tmp, "scope-proj"), join(tmp, "scope-home"));
	check("registry: 4 after load", reg.size === 4);

	const alphaDef = reg.get("alpha");
	check("registry.get('alpha'): found", alphaDef !== undefined);
	check("registry.get('alpha'): scope=user", alphaDef?.scope === "user");

	const betaDef = reg.get("beta");
	check("registry.get('beta'): proj scope wins", betaDef?.scope === "project");

	const nonExistent = reg.get("nonexistent");
	check("registry.get('nonexistent'): undefined", nonExistent === undefined);

	const all = reg.all();
	check("registry.all(): 4 items", all.length === 4);

	const scanned = reg.scannedDirs;
	check("registry.scannedDirs: non-empty", scanned.length >= 3);

	// ── readAgentMemory ──────────────────────────────────────────────────────
	const memHome = agentsDir("mem-home", ".svelka", "agents");

	// Write agent file so there's something to have memory for
	writeAgent(memHome, "alpha", "---\ndescription: test\n---\n# Alpha");

	// No memory files exist initially
	const noMem = readAgentMemory(
		"alpha",
		join(tmp, "mem-proj"),
		join(tmp, "mem-home"),
	);
	check("readAgentMemory: undefined when no memory file", noMem === undefined);

	// Write memory at user scope
	const userMemDir = agentsDir(
		"mem-home",
		".svelka",
		"agents",
		"memory",
		"alpha",
	);
	writeFileSync(join(userMemDir, "MEMORY.md"), "User memory content");
	const userMem = readAgentMemory(
		"alpha",
		join(tmp, "mem-proj"),
		join(tmp, "mem-home"),
	);
	check("readAgentMemory: reads user scope", userMem === "User memory content");

	// Write memory at local scope (should win)
	const localMemDir = agentsDir(
		"mem-proj",
		".svelka",
		"agents.local",
		"memory",
		"alpha",
	);
	writeFileSync(join(localMemDir, "MEMORY.md"), "Local memory content (wins)");
	const localMem = readAgentMemory(
		"alpha",
		join(tmp, "mem-proj"),
		join(tmp, "mem-home"),
	);
	check(
		"readAgentMemory: local scope wins",
		localMem === "Local memory content (wins)",
	);

	// ── reload idempotent ────────────────────────────────────────────────────
	reg.load(join(tmp, "scope-proj"), join(tmp, "scope-home"));
	check("registry: reload idempotent, still 4", reg.size === 4);

	console.error(`\nsmoke-agent-registry: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
