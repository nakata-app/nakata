// Smoke test for instruction-files (project/user instruction discovery) + memdir
// persistent memory. No provider / no network. Temp dirs isolate the tests.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deleteMemory,
	listMemory,
	loadMemoryPrompt,
	sanitizeMemoryName,
	writeMemory,
} from "../src/memdir/memdir.ts";
import { memoryTool } from "../src/tools/memory.ts";
import type { ToolContext } from "../src/tools/types.ts";
import {
	filterInjectedMemoryFiles,
	getInstructionSection,
	getMemoryFiles,
} from "../src/utils/instruction-files.ts";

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

function write(path: string, contents: string): void {
	writeFileSync(path, contents, "utf8");
}

async function main(): Promise<void> {
	// ── 1. claudemd discovery ───────────────────────────────────────────────────
	console.error("[1] getMemoryFiles + getInstructionSection");
	const proj = mkdtempSync(join(tmpdir(), "svelka-mem-proj-"));
	try {
		write(join(proj, "AGENTS.md"), "agents root instructions");
		mkdirSync(join(proj, "sub"));
		write(join(proj, "sub", "AGENTS.md"), "agents sub instructions");

		const files = await getMemoryFiles(join(proj, "sub"));
		const projFiles = files.filter((f) => f.path.startsWith(proj));
		const paths = projFiles.map((f) => f.path);
		check("root AGENTS.md found", paths.includes(join(proj, "AGENTS.md")));
		check("sub AGENTS.md found", paths.includes(join(proj, "sub", "AGENTS.md")));
		check(
			"all discovered files are type=project",
			projFiles.every((f) => f.type === "project"),
		);
		// Ordering: root before sub (less specific first).
		const iRootAgents = paths.indexOf(join(proj, "AGENTS.md"));
		const iSubAgents = paths.indexOf(join(proj, "sub", "AGENTS.md"));
		check("root injected before sub (less specific first)", iRootAgents < iSubAgents);

		// Render.
		const rendered = getInstructionSection(filterInjectedMemoryFiles(projFiles));
		check("render has the section header", rendered.includes("# Project & User Instructions"));
		check("render includes a file's content", rendered.includes("agents root instructions"));
		check("render includes the file path", rendered.includes(join(proj, "AGENTS.md")));
		check("render has NO literal undefined", !rendered.includes("undefined"));
		check("render has NO literal null", !/\bnull\b/.test(rendered));

		// Empty content is skipped.
		write(join(proj, "sub", "AGENTS.md"), "   \n  ");
		const files2 = await getMemoryFiles(join(proj, "sub"));
		const r2 = getInstructionSection(files2.filter((f) => f.path.startsWith(proj)));
		check("empty-content file not rendered as a block", !r2.includes(`Contents of ${join(proj, "sub", "AGENTS.md")}`));
	} finally {
		rmSync(proj, { recursive: true, force: true });
	}
	check("empty file list → ''", getInstructionSection([]) === "");

	// ── 2. memdir loading ───────────────────────────────────────────────────────
	console.error("[2] loadMemoryPrompt");
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-mem-home-"));
		try {
			check("no .svelka → null", (await loadMemoryPrompt(home)) === null);

			mkdirSync(join(home, ".svelka"), { recursive: true });
			write(join(home, ".svelka", "memory.md"), "top-level memory fact");
			const m1 = await loadMemoryPrompt(home);
			check("memory.md loaded", m1 !== null && m1.includes("top-level memory fact"));
			check("memory section header present", m1 !== null && m1.includes("# Memory"));

			mkdirSync(join(home, ".svelka", "memory"), { recursive: true });
			write(join(home, ".svelka", "memory", "a-fact.md"), "fact A");
			write(join(home, ".svelka", "memory", "b-fact.md"), "fact B");
			write(join(home, ".svelka", "memory", "note.txt"), "ignored non-md");
			const m2 = await loadMemoryPrompt(home);
			check("dir memory files loaded", m2 !== null && m2.includes("fact A") && m2.includes("fact B"));
			check("non-md ignored", m2 !== null && !m2.includes("ignored non-md"));
			check("sorted order a before b", m2 !== null && m2.indexOf("fact A") < m2.indexOf("fact B"));
			check("memory render has NO literal undefined", m2 !== null && !m2.includes("undefined"));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
		// Empty memory files → null (nothing to inject).
		const home2 = mkdtempSync(join(tmpdir(), "svelka-mem-empty-"));
		try {
			mkdirSync(join(home2, ".svelka", "memory"), { recursive: true });
			write(join(home2, ".svelka", "memory", "blank.md"), "  \n ");
			check("all-empty memory → null", (await loadMemoryPrompt(home2)) === null);
		} finally {
			rmSync(home2, { recursive: true, force: true });
		}
	}

	// ── 3. memdir WRITE side + the read-back loop ───────────────────────────────
	console.error("[3] writeMemory / listMemory / deleteMemory");
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-memw-"));
		try {
			// write → loadMemoryPrompt reads it back (the loop the Memory tool closes).
			const w = writeMemory("decisions", "we chose Bun over Node", home);
			check("write succeeds", w.ok === true);
			check("written file is under the memory dir", w.ok && w.path.endsWith(join(".svelka", "memory", "decisions.md")));
			const loaded = await loadMemoryPrompt(home);
			check("written memory loads back into the prompt", loaded !== null && loaded.includes("we chose Bun over Node"));

			// A ".md"-suffixed name maps to the same slug; replacement must
			// acknowledge the current revision instead of overwriting a peer.
			const revision = listMemory(home).find(entry => entry.name === "decisions")?.revision;
			const w2 = writeMemory("decisions.md", "updated decision", home, "semantic", revision);
			check("write with .md suffix targets the same slug", w2.ok === true && w2.name === "decisions");
			const loaded2 = await loadMemoryPrompt(home);
			check("update overwrites, not appends", loaded2 !== null && loaded2.includes("updated decision") && !loaded2.includes("we chose Bun over Node"));

			// list
			writeMemory("prefs", "user likes short answers", home);
			const entries = listMemory(home);
			check("list returns both facts", entries.length === 2 && entries.some((e) => e.name === "decisions") && entries.some((e) => e.name === "prefs"));
			check("list preview is the first line", entries.find((e) => e.name === "prefs")?.preview === "user likes short answers");

			// delete
			const d = deleteMemory("prefs", home, entries.find(entry => entry.name === "prefs")?.revision);
			check("delete reports deleted", d.ok === true && d.deleted === true);
			check("deleted file is gone from list", listMemory(home).every((e) => e.name !== "prefs"));
			const d2 = deleteMemory("prefs", home);
			check("delete of a missing memory is ok+false (not an error)", d2.ok === true && d2.deleted === false);

			// empty content is refused (memdir would skip it anyway).
			check("empty content refused", writeMemory("x", "   ", home).ok === false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── 3b. SECURITY: name sanitization (path traversal) ────────────────────────
	console.error("[3b] sanitizeMemoryName");
	check("plain slug accepted", sanitizeMemoryName("my-fact_1.2") === "my-fact_1.2");
	check(".md stripped", sanitizeMemoryName("note.md") === "note");
	check("path traversal '../etc' REJECTED", sanitizeMemoryName("../etc") === null);
	check("slash REJECTED", sanitizeMemoryName("a/b") === null);
	check("absolute path REJECTED", sanitizeMemoryName("/etc/passwd") === null);
	check("'..' REJECTED", sanitizeMemoryName("..") === null);
	check("leading dot (hidden) REJECTED", sanitizeMemoryName(".secret") === null);
	check("empty REJECTED", sanitizeMemoryName("   ") === null);
	check("overlong REJECTED", sanitizeMemoryName("a".repeat(101)) === null);
	{
		// A traversal name must NOT write outside the memory dir.
		const home = mkdtempSync(join(tmpdir(), "svelka-memsec-"));
		try {
			const w = writeMemory("../escape", "should not be written", home);
			check("writeMemory refuses a traversal name", w.ok === false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── 4. Memory tool: routing + validation (non-writing paths) ────────────────
	console.error("[4] Memory tool");
	{
		const ctx: ToolContext = { cwd: "/tmp", env: {}, readFileState: new Map() };
		check(
			"Memory delegates response behavior preferences to autonomous learning",
			memoryTool.description.includes("Do not save user response behavior preferences"),
		);
		check("missing action -> unknown action error", Boolean((await memoryTool.execute({}, ctx)).isError));
		check("unknown action errors", Boolean((await memoryTool.execute({ action: "frobnicate" }, ctx)).isError));
		check("write without name errors", Boolean((await memoryTool.execute({ action: "write", content: "x" }, ctx)).isError));
		check("write without content errors", Boolean((await memoryTool.execute({ action: "write", name: "x" }, ctx)).isError));
		check("delete without name errors", Boolean((await memoryTool.execute({ action: "delete" }, ctx)).isError));
		// list is read-only against the real home: just assert it returns text, no throw.
		const ls = await memoryTool.execute({ action: "list" }, ctx);
		check("list returns a string without error", !ls.isError && typeof ls.content === "string");
		// delete of a clearly-absent slug is a harmless no-op (does not pollute home).
		const dn = await memoryTool.execute({ action: "delete", name: "svelka-smoke-absent-xyz" }, ctx);
		check("delete of absent memory reports 'no memory'", !dn.isError && dn.content.includes("no memory"));
	}

	console.error(`\nsmoke-memory: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-memory crashed:", e);
	process.exit(1);
});
