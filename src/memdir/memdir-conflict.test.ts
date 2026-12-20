import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteMemory, listMemory, writeMemory } from "./memdir.ts";
import { memoryTool } from "../tools/memory.ts";
import type { ToolContext } from "../tools/types.ts";

test("blind and stale peer writes cannot replace an existing memory", () => {
	const home = mkdtempSync(join(tmpdir(), "memory-conflict-"));
	try {
		expect(writeMemory("fact", "initial fact", home).ok).toBe(true);
		const initial = listMemory(home)[0]!;
		const blind = writeMemory("fact", "peer overwrite", home);
		expect(blind.ok).toBe(false);
		if (!blind.ok) expect(blind.error).toContain("conflict");
		expect(readFileSync(initial.path, "utf8")).toBe("initial fact\n");
		expect(initial.revision).toMatch(/^[a-f0-9]{64}$/);
		expect(writeMemory("fact", "updated fact", home, "semantic", initial.revision).ok).toBe(true);
		const stale = writeMemory("fact", "stale peer", home, "semantic", initial.revision);
		expect(stale.ok).toBe(false);
		expect(readFileSync(initial.path, "utf8")).toBe("updated fact\n");
		expect(writeMemory("fact", "updated fact", home).ok).toBe(true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("an expected revision cannot resurrect a concurrently deleted memory", () => {
	const home = mkdtempSync(join(tmpdir(), "memory-deleted-"));
	try {
		expect(writeMemory("fact", "initial fact", home).ok).toBe(true);
		const initial = listMemory(home)[0]!;
		rmSync(initial.path);
		expect(writeMemory("fact", "stale peer", home, "semantic", initial.revision).ok).toBe(false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("delete cannot erase a peer update using an old revision or no revision", () => {
	const home = mkdtempSync(join(tmpdir(), "memory-delete-conflict-"));
	try {
		writeMemory("fact", "initial", home);
		const initial = listMemory(home)[0]!;
		writeMemory("fact", "peer update", home, "semantic", initial.revision);
		expect(deleteMemory("fact", home).ok).toBe(false);
		expect(deleteMemory("fact", home, initial.revision).ok).toBe(false);
		const current = listMemory(home)[0]!;
		expect(deleteMemory("fact", home, current.revision)).toEqual({ ok: true, deleted: true });
		expect(deleteMemory("fact", home)).toEqual({ ok: true, deleted: false });
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Memory tool exposes and enforces the revision when replacing a fact", async () => {
	const home = mkdtempSync(join(tmpdir(), "memory-tool-conflict-"));
	const previous = process.env.SVELKA_RUNTIME_HOME;
	const previousNakata = process.env.NAKATA_RUNTIME_HOME;
	process.env.SVELKA_RUNTIME_HOME = home;
	// nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
	// shadow the temp home and write to the operator's real memory dir.
	process.env.NAKATA_RUNTIME_HOME = home;
	try {
		const ctx = {} as ToolContext;
		await memoryTool.execute({ action: "write", name: "fact", content: "initial fact" }, ctx);
		const blind = await memoryTool.execute({ action: "write", name: "fact", content: "new fact" }, ctx);
		expect(blind.isError).toBe(true);
		const listed = await memoryTool.execute({ action: "list" }, ctx);
		const revision = listed.content.match(/revision=([a-f0-9]{64})/)?.[1];
		expect(revision).toBeDefined();
		const updated = await memoryTool.execute({ action: "write", name: "fact", content: "new fact", expectedRevision: revision }, ctx);
		expect(updated.isError).not.toBe(true);
		expect(readFileSync(join(home, ".svelka/memory/fact.md"), "utf8")).toBe("new fact\n");
	} finally {
		if (previous === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = previous;
		if (previousNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = previousNakata;
		rmSync(home, { recursive: true, force: true });
	}
});

test("two processes sharing a revision cannot both replace the same fact", async () => {
	const home = mkdtempSync(join(tmpdir(), "memory-peer-conflict-"));
	try {
		writeMemory("fact", "initial", home);
		const revision = listMemory(home)[0]!.revision;
		const module = new URL("./memdir.ts", import.meta.url).pathname;
		const children = ["first", "second"].map(content => Bun.spawn([
			process.execPath, "-e",
			`import { writeMemory } from ${JSON.stringify(module)}; console.log(JSON.stringify(writeMemory("fact", ${JSON.stringify(content)}, ${JSON.stringify(home)}, "semantic", ${JSON.stringify(revision)})));`,
		], { stdout: "pipe", stderr: "pipe" }));
		const results = await Promise.all(children.map(async child => {
			const output = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			return JSON.parse(output) as { ok: boolean };
		}));
		expect(results.filter(result => result.ok)).toHaveLength(1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a peer delete and replacement sharing a revision cannot both succeed", async () => {
	const home = mkdtempSync(join(tmpdir(), "memory-delete-race-"));
	try {
		writeMemory("fact", "initial", home);
		const revision = listMemory(home)[0]!.revision;
		const module = new URL("./memdir.ts", import.meta.url).pathname;
		const args = `${JSON.stringify(home)}, ${JSON.stringify(revision)}`;
		const operations = [
			`deleteMemory("fact", ${args})`,
			`writeMemory("fact", "replacement", ${JSON.stringify(home)}, "semantic", ${JSON.stringify(revision)})`,
		];
		const children = operations.map(operation => Bun.spawn([
			process.execPath, "-e", `import { writeMemory, deleteMemory } from ${JSON.stringify(module)}; console.log(JSON.stringify(${operation}));`,
		], { stdout: "pipe", stderr: "pipe" }));
		const results = await Promise.all(children.map(async child => {
			const output = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			return JSON.parse(output) as { ok: boolean };
		}));
		expect(results.filter(result => result.ok)).toHaveLength(1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
