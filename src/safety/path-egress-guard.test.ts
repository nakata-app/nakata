import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateToolArgumentPaths, evaluateToolPathSafety } from "./path-egress-guard.ts";
import { evaluateSinkExecution, TaintLedger } from "./taint-isolation.ts";

function fixture<T>(fn: (root: string, outside: string, home: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "nk-path-policy-"));
	const root = join(dir, "workspace"), outside = join(dir, "outside"), home = join(dir, "dummy-home");
	mkdirSync(root); mkdirSync(outside); mkdirSync(home);
	try { return fn(root, outside, home); } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function asyncFixture(fn: (root: string, outside: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "nk-path-executor-"));
	const root = join(dir, "workspace"), outside = join(dir, "outside");
	mkdirSync(root); mkdirSync(outside);
	try { await fn(root, outside); } finally { rmSync(dir, { recursive: true, force: true }); }
}
describe("credential path rules", () => {
	test.each([
		"~/.ssh", "~/.ssh/config", "~/.ssh/id_rsa", "~/.aws", "~/.aws/credentials",
		"~/.aws/config", "~/.gnupg", "~/.gnupg/private-keys-v1.d/dummy",
		"~/.kube/config", "~/.config/gcloud", "~/.config/gcloud/dummy",
		"~/.npmrc", "~/.pypirc", "~/.netrc", "~/.svelka/dummy", "~/.nakata/dummy",
		"dummy/etc/shadow", "dummy/etc/sudoers", "dummy/etc/sudoers.d/demo",
		".git/credentials", ".git/hooks", ".git/hooks/dummy", "id_rsa", "id_ed25519",
		"dummy.pem", "dummy.key", "nested/DUMMY.PEM", "nested/DUMMY.KEY",
		".env", ".env.local", ".env.production", ".env.example.local", ".ENV",
		"nested/.env.test", "./.env", "nested/../.env", "nested/.ssh/../safe.txt",
		"../.env", "nested/.AWS/dummy", "nested/.NETRC", "nested/.git/HOOKS/demo",
	])("blocks synthetic credential candidate %s", path => fixture((root, _outside, home) => {
		expect(evaluateToolPathSafety(path, { cwd: root, homeDirectory: home }).verdict).toBe("BLOCK");
	}));
	test.each([
		".env.example", ".env.sample", ".env.template", ".env.schema",
		"nested/.env.example", ".env.EXAMPLE", "safe.txt", "src/index.ts",
		"nested/new/child.txt", ".gitignore", "id_rsa.pub", "id_ed25519.pub",
		"dummy.pem.txt", "dummy.key.pub", ".environment", ".ssh-notes",
		".aws-example", ".kube/readme.md", ".config/gcloud-notes",
		"nested/../safe.txt", ".", "./safe.txt", "folder name/safe.txt",
	])("allows benign candidate %s", path => fixture(root => {
		expect(evaluateToolPathSafety(path, { workspaceRoot: root }).verdict).toBe("ALLOW");
	}));
	test.each([
		"", " ", " leading", "trailing ", "a\0b", "a\nb", "a\rb", "a\tb",
		"a\u001fb", "a\u007fb", "a\u202eb", "a\u202ab", "a\u2066b", "a\u2069b",
		"a\u200fb", "a\u061cb", "file://remote.invalid/dummy", "file://user@localhost/dummy",
		"file:///synthetic/%00", "file:///synthetic/%0a", "file:///synthetic/%E2%80%AE",
		"file:///synthetic/../dummy", "file:///synthetic/%2e%2e/dummy",
		"file:///synthetic/%2f/dummy", "file:///synthetic/%5c/dummy",
		"file:///synthetic/%252e/dummy", "file:///synthetic/%zz",
		"file:///synthetic?query", "file:///synthetic#fragment", "file:relative",
		"~other/dummy", "C:\\synthetic\\dummy", "//synthetic/dummy",
	])("rejects malformed input %j", path => fixture(root => {
		expect(evaluateToolPathSafety(path, { cwd: root }).verdict).toBe("BLOCK");
	}));
	test("safe local file URI", () => fixture(root => {
		expect(evaluateToolPathSafety(`file://${root}/safe.txt`, { workspaceRoot: root }).verdict).toBe("ALLOW");
	}));
	test("encoded credential name rejected", () => fixture(root => {
		expect(evaluateToolPathSafety(`file://${root}/%2eenv`, { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
});
describe("workspace and canonical path rules", () => {
	test("relative escape", () => fixture(root => expect(evaluateToolPathSafety("../outside/dummy", { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("absolute sibling escape", () => fixture((root, outside) => expect(evaluateToolPathSafety(join(outside, "dummy"), { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("prefix collision", () => fixture(root => expect(evaluateToolPathSafety(`${root}-other/dummy`, { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("home expansion inside root", () => fixture(root => expect(evaluateToolPathSafety("~/safe", { workspaceRoot: root, homeDirectory: root }).verdict).toBe("ALLOW")));
	test("home expansion outside root", () => fixture((root, _outside, home) => expect(evaluateToolPathSafety("~/safe", { workspaceRoot: root, homeDirectory: home }).verdict).toBe("BLOCK")));
	test("cwd honored", () => fixture((root, outside) => expect(evaluateToolPathSafety("safe", { workspaceRoot: root, cwd: outside }).verdict).toBe("BLOCK")));
	test("missing root fails", () => fixture(root => expect(evaluateToolPathSafety("safe", { workspaceRoot: join(root, "missing") }).verdict).toBe("BLOCK")));
	test("relative root fails", () => expect(evaluateToolPathSafety("safe", { workspaceRoot: "dummy" }).verdict).toBe("BLOCK"));
	test("file root fails", () => fixture(root => {
		const file = join(root, "dummy"); writeFileSync(file, "synthetic");
		expect(evaluateToolPathSafety("safe", { workspaceRoot: file }).verdict).toBe("BLOCK");
	}));
	test("new path through external symlink", () => fixture((root, outside) => {
		symlinkSync(outside, join(root, "link"));
		expect(evaluateToolPathSafety("link/new/file.txt", { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
	test("existing file through external symlink", () => fixture((root, outside) => {
		writeFileSync(join(outside, "dummy"), "synthetic"); symlinkSync(outside, join(root, "link"));
		expect(evaluateToolPathSafety("link/dummy", { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
	test("internal symlink allowed", () => fixture(root => {
		mkdirSync(join(root, "inside")); symlinkSync(join(root, "inside"), join(root, "link"));
		expect(evaluateToolPathSafety("link/new", { workspaceRoot: root }).verdict).toBe("ALLOW");
	}));
	test("dangling symlink blocked", () => fixture(root => {
		symlinkSync(join(root, "missing"), join(root, "link"));
		expect(evaluateToolPathSafety("link/new", { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
	test("symlink loop blocked", () => fixture(root => {
		symlinkSync("link", join(root, "link"));
		expect(evaluateToolPathSafety("link/new", { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
	test("symlink to synthetic credential blocked without workspace", () => fixture(root => {
		writeFileSync(join(root, ".env"), "synthetic"); symlinkSync(join(root, ".env"), join(root, "link"));
		expect(evaluateToolPathSafety("link", { cwd: root }).verdict).toBe("BLOCK");
	}));
	test("ambiguous parent through symlink", () => fixture((root, outside) => {
		mkdirSync(join(outside, "nested")); symlinkSync(join(outside, "nested"), join(root, "link"));
		expect(evaluateToolPathSafety("link/../safe", { workspaceRoot: root }).verdict).toBe("BLOCK");
	}));
	test("exact outside override", () => fixture((root, outside) => {
		const path = join(outside, "dummy"); expect(evaluateToolPathSafety(path, { workspaceRoot: root, allowedPaths: [path] }).verdict).toBe("ALLOW");
	}));
	test("override does not grant children", () => fixture((root, outside) => {
		expect(evaluateToolPathSafety(join(outside, "dummy"), { workspaceRoot: root, allowedPaths: [outside] }).verdict).toBe("BLOCK");
	}));
	test("exact credential override", () => fixture(root => {
		const path = join(root, ".env"); expect(evaluateToolPathSafety(path, { workspaceRoot: root, allowedPaths: [path] }).verdict).toBe("ALLOW");
	}));
	test("canonical alias override", () => fixture((root, outside) => {
		symlinkSync(outside, join(root, "link")); const path = join(outside, "dummy");
		expect(evaluateToolPathSafety("link/dummy", { workspaceRoot: root, allowedPaths: [path] }).verdict).toBe("ALLOW");
	}));
	test("override cannot admit controls", () => fixture(root => {
		const path = join(root, "a\u202eb"); expect(evaluateToolPathSafety(path, { allowedPaths: [path] }).verdict).toBe("BLOCK");
	}));
	test("override cannot admit NUL", () => fixture(root => {
		const path = join(root, "a\0b"); expect(evaluateToolPathSafety(path, { allowedPaths: [path] }).verdict).toBe("BLOCK");
	}));
	test("no wildcard override", () => fixture((root, outside) => {
		expect(evaluateToolPathSafety(join(outside, "dummy"), { workspaceRoot: root, allowedPaths: [join(outside, "*")] }).verdict).toBe("BLOCK");
	}));
});
describe("sink integration", () => {
	test.each(["Read", "Write", "Edit", "MultiEdit", "mcp__dummy__read_file", "mcp__dummy__upload", "LS", "Glob", "Grep"])("blocks nested path in %s before taint", name => fixture(root => {
		expect(evaluateSinkExecution(undefined, { name, args: { nested: [{ file_path: ".env" }] }, workspaceRoot: root }).reason).toContain("PATH");
	}));
	test.each(["Write", "Edit", "MultiEdit", "mcp__dummy__upload", "mcp__dummy__write_file", "mcp__dummy__uploadFile", "mcp__dummy__writeFile"])("tainted write remains blocked with approval %s", name => fixture(root => {
		const ledger = new TaintLedger(); ledger.tag("synthetic", "violet-marker");
		expect(evaluateSinkExecution(ledger, { name, args: { path: "safe", content: "violet-marker" }, workspaceRoot: root, operatorApproved: true }).verdict).toBe("BLOCK");
	}));
	test("no ledger, host approval cannot override credential", () => fixture(root => {
		expect(evaluateSinkExecution(undefined, { name: "Write", args: { file_path: ".env" }, workspaceRoot: root, operatorApproved: true }).verdict).toBe("BLOCK");
	}));
	test("nested path arrays", () => fixture(root => expect(evaluateToolArgumentPaths("mcp__dummy__read", { paths: ["safe", ".env"] }, { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("malformed path array", () => fixture(root => expect(evaluateToolArgumentPaths("Read", { paths: ["safe", 12] }, { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("accessor rejected without invocation", () => {
		let called = 0; const args = { get path() { called++; return "safe"; } };
		expect(evaluateToolArgumentPaths("Read", args).verdict).toBe("BLOCK"); expect(called).toBe(0);
	});
	test("cycle rejected", () => {
		const args: Record<string, unknown> = {}; args.self = args;
		expect(evaluateToolArgumentPaths("Read", args).verdict).toBe("BLOCK");
	});
	test("shell literal safe", () => fixture(root => expect(evaluateToolArgumentPaths("Bash", { command: "cat safe.txt" }, { workspaceRoot: root }).verdict).toBe("ALLOW")));
	test("shell credential operand", () => fixture(root => expect(evaluateToolArgumentPaths("Bash", { command: "cat .env" }, { cwd: root }).verdict).toBe("BLOCK")));
	test("shell relative escape", () => fixture(root => expect(evaluateToolArgumentPaths("Bash", { command: "cat ../outside/dummy" }, { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("opaque shell under workspace fails", () => fixture(root => expect(evaluateToolArgumentPaths("Bash", { command: "echo synthetic | cat" }, { workspaceRoot: root }).verdict).toBe("BLOCK")));
	test("non-path tool untouched", () => expect(evaluateToolArgumentPaths("display", { path: ".env" }).verdict).toBe("ALLOW"));
	test("MCP pre-dispatch rejects credential", () => fixture(root => expect(() => guardMcpSink({ workspaceRoot: root }, "mcp__dummy__read", { path: ".env" })).toThrow("PATH")));
	test("MCP host allowlist propagated", () => fixture(root => expect(() => guardMcpSink({ workspaceRoot: root, allowedPaths: [join(root, ".env")] }, "mcp__dummy__read", { path: ".env" })).not.toThrow()));
	test("model allowlist ignored", () => fixture(root => expect(() => guardMcpSink({ workspaceRoot: root }, "mcp__dummy__read", { path: ".env", allowedPaths: [join(root, ".env")] })).toThrow("PATH")));
	test("shared executor refuses before execute and non-opt-in remains compatible", async () => asyncFixture(async root => {
		const registry = new ToolRegistry(); let calls = 0;
		registry.register({ name: "Read", description: "dummy", inputSchema: { type: "object" }, readOnly: true, async execute() { calls++; return { content: "synthetic" }; } });
		const ctx = { cwd: root, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Read", input: { file_path: ".env" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { workspaceRoot: root })(call)).isError).toBe(true);
		expect(calls).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(calls).toBe(1);
	}));
	test("shared executor uses actual cwd", async () => asyncFixture(async (root, outside) => {
		const registry = new ToolRegistry(); let calls = 0;
		registry.register({ name: "Read", description: "dummy", inputSchema: { type: "object" }, readOnly: true, async execute() { calls++; return { content: "synthetic" }; } });
		const run = makeExecuteTool(registry, { cwd: outside, env: {}, readFileState: new Map() }, undefined, { workspaceRoot: root });
		expect((await run({ id: "dummy", name: "Read", input: { file_path: "safe" } })).isError).toBe(true);
		expect(calls).toBe(0);
	}));
	test("native MCP never dispatches blocked path", async () => asyncFixture(async root => {
		let starts = 0, sends = 0;
		const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, {
			start: () => { starts++; return "aaaa0001"; },
			session: () => ({ id: "aaaa0001", relay: "ws://example.invalid" }),
			resolveTarget: to => to,
			send: async () => { sends++; return { id: "dummy", state: "transport_delivered", attempts: 1 }; },
		}, { workspaceRoot: root });
		try {
			await expect(client.callTool("wire_send", { to: "bbbb0002", message: ".env" })).rejects.toThrow("PATH");
			expect(starts).toBe(0); expect(sends).toBe(0);
		} finally { client.close(); }
	}));
});

test("path-shaped map key checked", () => fixture(root => expect(evaluateToolArgumentPaths("mcp__dummy__read", { nested: { "../outside/dummy": true } }, { workspaceRoot: root }).verdict).toBe("BLOCK")));
test("implicit directory outside workspace blocked", () => fixture((root, outside) => expect(evaluateToolArgumentPaths("Glob", { pattern: "*.txt" }, { workspaceRoot: root, cwd: outside }).verdict).toBe("BLOCK")));
