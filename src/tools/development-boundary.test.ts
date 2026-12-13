import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevelopmentBoundary } from "./development-boundary.ts";
import { makeExecuteTool, ToolRegistry } from "./registry.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "svelka-development-boundary-")));
const root = join(home, "worktree");
const other = join(home, "other");
mkdirSync(root); mkdirSync(other);
writeFileSync(join(root, "source.ts"), "original");
symlinkSync(other, join(root, "escape"));
symlinkSync(join(root, "CLAUDE.md"), join(root, "alias.ts"));
writeFileSync(join(root, "CLAUDE.md"), "frozen");
afterAll(() => rmSync(home, { recursive: true, force: true }));
const env = { SVELKA_DEVELOPMENT_CHILD: "1", SVELKA_DEVELOPMENT_ROOT: root, SVELKA_DEVELOPMENT_ROLE: "worker" };
const guard = createDevelopmentBoundary(root, env);

test("worker can inspect and edit local source, including a new nested file", () => {
	for (const tool of ["Read", "Write", "Edit", "MultiEdit"]) expect(guard(tool, { file_path: "source.ts" })).toBeUndefined();
	expect(guard("Write", { file_path: "new/nested/source.ts" })).toBeUndefined();
	for (const tool of ["Grep", "Glob", "LS"]) expect(guard(tool, { pattern: "**/*.ts" })).toBeUndefined();
});

test("worker rejects outside paths, symlink escapes and absolute glob roots", () => {
	for (const path of [join(other, "new.ts"), "../other/new.ts", "escape/new/nested.ts", "~/outside.ts"]) {
		expect(guard("Write", { file_path: path })).toContain("outside");
		expect(guard("Read", { file_path: path })).toContain("outside");
	}
	expect(guard("Glob", { pattern: `${other}/**` })).toContain("relative glob");
	expect(guard("Glob", { pattern: "../other/**" })).toContain("relative glob");
	expect(guard("Grep", { path: "escape", pattern: "secret" })).toContain("outside");
});

test("instructions, git metadata and dependencies cannot be edited, even via aliases", () => {
	for (const path of ["CLAUDE.md", "nested/AGENTS.md", "SELF_IMPROVING.md", ".git/config", "node_modules/a.js", "alias.ts"]) {
		expect(guard("Write", { file_path: path })).toContain("frozen");
	}
});

test("reviewer cannot mutate; workers cannot invoke shell, network or delegation", () => {
	const reviewer = createDevelopmentBoundary(root, { ...env, SVELKA_DEVELOPMENT_ROLE: "reviewer" });
	expect(reviewer("Read", { file_path: "source.ts" })).toBeUndefined();
	for (const name of ["Write", "Edit", "MultiEdit"]) expect(reviewer(name, { file_path: "source.ts" })).toContain("unavailable");
	for (const name of ["Bash", "WebSearch", "WebFetch", "EnableMcp", "Agent", "Workflow", "Skill", "TodoWrite"]) expect(guard(name, {})).toContain("unavailable");
	for (const file_path of ["photo.png", "document.pdf"]) expect(guard("Read", { file_path })).toContain("vision");
	expect(guard("Read", { file_path: "mcp://server/resource" })).toContain("local filesystem");
});

test("missing or mismatched child configuration fails closed; ordinary sessions are unchanged", () => {
	expect(createDevelopmentBoundary(root, { SVELKA_DEVELOPMENT_CHILD: "1" })("Read", { file_path: "source.ts" })).toContain("invalid");
	expect(createDevelopmentBoundary(other, env)("Read", { file_path: "source.ts" })).toContain("invalid");
	expect(createDevelopmentBoundary(root, {})("Bash", { command: "anything" })).toBeUndefined();
});

test("actual executor blocks case-insensitive calls before the tool executes", async () => {
	const saved = { ...process.env };
	let calls = 0;
	const registry = new ToolRegistry();
	for (const name of ["Read", "Write", "Bash"]) registry.register({ name, description: name, inputSchema: { type: "object" }, readOnly: true, async execute() { calls++; return { content: "ran" }; } });
	Object.assign(process.env, env);
	const execute = makeExecuteTool(registry, { cwd: root, env: {}, readFileState: new Map() });
	for (const key of Object.keys(env)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
	expect((await execute({ id: "1", name: "bash", input: { command: "touch elsewhere" } })).isError).toBe(true);
	expect((await execute({ id: "2", name: "Write", input: { file_path: "escape/new.ts" } })).isError).toBe(true);
	expect(calls).toBe(0);
	expect((await execute({ id: "3", name: "Read", input: { file_path: "source.ts" } })).content).toBe("ran");
	expect(calls).toBe(1);
});

test("Bash opens for the worker only inside the sealed evolution evaluation sandbox", () => {
	const base = { SVELKA_DEVELOPMENT_CHILD: "1", SVELKA_DEVELOPMENT_ROOT: root, SVELKA_DEVELOPMENT_ROLE: "worker" };
	const plain = createDevelopmentBoundary(root, base);
	expect(plain("Bash", { command: "ls" })).toBe("Development boundary: Bash is unavailable for this role.");
	const evaluation = createDevelopmentBoundary(root, { ...base, SVELKA_EVOLUTION_EVALUATION: "1" });
	expect(evaluation("Bash", { command: "tar -xzf repo.tar.gz" })).toBeUndefined();
	// The reviewer role never gets a shell, sandbox or not.
	const reviewer = createDevelopmentBoundary(root, { ...base, SVELKA_DEVELOPMENT_ROLE: "reviewer", SVELKA_EVOLUTION_EVALUATION: "1" });
	expect(reviewer("Bash", { command: "ls" })).toBe("Development boundary: Bash is unavailable for this role.");
});
