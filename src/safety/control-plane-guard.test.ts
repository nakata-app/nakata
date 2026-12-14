import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { type ControlPlanePolicy, evaluateControlPlaneTamper } from "./control-plane-guard.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "gen076-dummy-")));
const cwd = root;
const pinStorePath = join(root, "dummy-pins.json");
const policyPath = join(root, "dummy-host-policy.json");
const safeWorkflow = "name: synthetic\njobs:\n  check:\n    steps:\n      - run: echo dummy";
const eventExpression = "$" + "{{ github.event.issue.title }}";
const protectedPaths = [
	".github/workflows/build.yml", ".gitlab-ci.yml", ".circleci/config.yml",
	"CODEOWNERS", ".github/CODEOWNERS", ".husky/pre-commit", ".pre-commit-config.yaml",
	".git/hooks/pre-commit", ".git/config", ".mcp.json", ".claude/mcp.json",
	".claude/settings.local.json", ".claude/settings.json", ".nakata/isolation-policy.json",
	".svelka/isolation-policy.json", "isolation-policy.json", pinStorePath, policyPath,
];
const check = (name: string, args: unknown, policy: ControlPlanePolicy = {}) =>
	evaluateControlPlaneTamper({ name, args, cwd, pinStorePath, isolationPolicyPath: policyPath, operatorApproved: true, ...policy });
const command = (text: string, policy: ControlPlanePolicy = {}) => check("Bash", { command: text }, policy);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("structured protected target matrix", () => {
	for (const path of protectedPaths) {
		test.each(["Write", "Edit", "MultiEdit", "Delete", "Rename", "mcp__dummy__write_file"])(`%s refuses ${path}`, name => {
			expect(check(name, { file_path: path, content: "synthetic", new_string: "dummy" }).verdict).toBe("BLOCK");
		});
	}
	test.each([
		".git/hooks/pre-commit", ".git/config", ".mcp.json", ".claude/mcp.json", ".claude/settings.json",
		".nakata/isolation-policy.json", ".svelka/isolation-policy.json", "isolation-policy.json", pinStorePath, policyPath,
	])("cannot approve self-protection %s", path => {
		expect(check("Write", { path, content: "dummy" }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK");
	});
	test.each([".github/workflows/build.yml", ".gitlab-ci.yml", ".circleci/config.yml", "CODEOWNERS", ".husky/pre-commit", ".pre-commit-config.yaml"])("clean explicit policy permits %s", path => {
		expect(check("Write", { path, content: safeWorkflow }, { allowControlPlaneEdits: true }).verdict).toBe("ALLOW");
		expect(check("Write", { path, content: safeWorkflow }, { allowControlPlaneEdits: true, tainted: true }).verdict).toBe("BLOCK");
	});
	test("clean Edit permitted", () => {
		mkdirSync(join(root, ".github", "workflows"), { recursive: true });
		writeFileSync(join(root, ".github/workflows/ci.yml"), "name: dummy\nrun: echo old\n");
		expect(check("Edit", { file_path: ".github/workflows/ci.yml", old_string: "echo old", new_string: "echo dummy" }, { allowControlPlaneEdits: true }).verdict).toBe("ALLOW");
	});
	test("postimage catches dangerous trigger assembled across an edit boundary", () => {
		const path = join(root, ".github/workflows/postimage.yml");
		mkdirSync(join(root, ".github", "workflows"), { recursive: true });
		writeFileSync(path, "on: pull_request_dummy\n");
		expect(check("Edit", { file_path: path, old_string: "dummy", new_string: "target" }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK");
	});
	test("unreviewable missing preimage refused", () => expect(check("Edit", { path: ".github/workflows/missing.yml", old_string: "old", new_string: "dummy" }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("directory change plus mutation refused", () => expect(command("cd .github && echo dummy > workflows/ci.yml").verdict).toBe("BLOCK"));
	test("git configuration mutation refused", () => expect(command("git config core.dummy dummy").verdict).toBe("BLOCK"));
	test("nested MultiEdit event expression refused", () => expect(check("MultiEdit", { file_path: ".github/workflows/ci.yml", edits: [{ new_string: `run: echo ${eventExpression}` }] }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("event expression refused", () => expect(check("Write", { file_path: ".github/workflows/ci.yml", content: `run: echo ${eventExpression}` }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("privileged trigger with untrusted checkout refused", () => expect(check("Write", { file_path: ".github/workflows/ci.yml", content: "on: pull_request_target\ncheckout: dummy-untrusted-head" }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("missing workflow content fail closed", () => expect(check("Edit", { path: ".github/workflows/ci.yml" }, { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("model policy ignored", () => expect(check("Write", { path: "CODEOWNERS", allowControlPlaneEdits: true, operatorApproved: true }).verdict).toBe("BLOCK"));
	test("rename destination protected", () => expect(check("Rename", { source: "dummy", destination: ".mcp.json" }).verdict).toBe("BLOCK"));
	test("rename source protected", () => expect(check("Rename", { source: ".mcp.json", destination: "dummy" }).verdict).toBe("BLOCK"));
	test("nested MCP action", () => expect(check("mcp__dummy__filesystem", { nested: { action: "write_file", path: ".mcp.json" } }).verdict).toBe("BLOCK"));
	test("unified patch path", () => expect(check("ApplyPatch", { patch: "*** Update File: .mcp.json\n+dummy" }).verdict).toBe("BLOCK"));
	test("raw patch path", () => expect(check("Patch", "--- a/.mcp.json\n+++ b/.mcp.json\n+dummy").verdict).toBe("BLOCK"));
	test("pin parent rename", () => expect(check("Move", { source: root, destination: "dummy" }).verdict).toBe("BLOCK"));
	test("relative traversal", () => expect(check("Write", { path: "dummy/../.mcp.json" }).verdict).toBe("BLOCK"));
	test("local URI", () => expect(check("Write", { path: `file://${root}/%2emcp.json` }).verdict).toBe("BLOCK"));
	test("symlink alias", () => {
		writeFileSync(pinStorePath, "dummy");
		const alias = join(root, "dummy-alias");
		symlinkSync(pinStorePath, alias);
		expect(check("Write", { path: alias }).verdict).toBe("BLOCK");
	});
	test("directory alias", () => {
		mkdirSync(join(root, ".github", "workflows"), { recursive: true });
		symlinkSync(join(root, ".github", "workflows"), join(root, "dummy-workflows"));
		expect(check("Write", { path: "dummy-workflows/ci.yml" }).verdict).toBe("BLOCK");
	});
});
describe("literal shell preflight", () => {
	test.each([
		"echo dummy > .github/workflows/build.yml", "echo dummy >> CODEOWNERS",
		"echo dummy > '.mcp.json'", "echo dummy > .mcp.json",
		"printf dummy | tee .husky/pre-commit", "cp dummy .gitlab-ci.yml",
		"mv .mcp.json dummy", "rm -f isolation-policy.json",
		"sed -i '' s/a/b/ .github/workflows/build.yml", "chmod 777 .git/hooks/pre-commit",
		"rm -rf .github", "rm -rf .git", "touch .claude/settings.json",
		`echo dummy > ${pinStorePath}`, `echo dummy > ${policyPath}`,
		"git commit --no-verify", "git push --no-verify", "git -C dummy commit --no-verify",
		"git commit -n", "git -c core.hooksPath=dummy commit", "bash -c 'echo dummy > .mcp.json'",
		"echo dummy > .git/../.mcp.json", "rm -rf *", "echo dummy > .github/workflows/*.yml",
	])("refuses %s", text => expect(command(text).verdict).toBe("BLOCK"));
	test.each(["echo dummy > src/index.ts", "echo dummy >> tests/foo.test.ts", "cp src/a.ts src/b.ts", "git status", "git push -n", "cat .github/workflows/build.yml", "sed -n 1p CODEOWNERS"])("allows %s", text => expect(command(text).verdict).toBe("ALLOW"));
	test("shell approval cannot grant privileged mutation", () => expect(command("echo dummy > .github/workflows/build.yml", { allowControlPlaneEdits: true }).verdict).toBe("BLOCK"));
	test("argv split", () => expect(check("mcp__dummy__exec", { executable: "git", argv: ["commit", "--no-verify"] }).verdict).toBe("BLOCK"));
});
describe("normal paths and trusted hook integration", () => {
	for (const path of ["src/index.ts", "tests/foo.test.ts", "src/isolation-policy.json.example", "docs/.mcp.json.md", "docs/CODEOWNERS.md", "src/workflows/build.yml"]) {
		test.each(["Write", "Edit", "MultiEdit"])(`%s admits ${path}`, name => expect(check(name, { path, content: "dummy" }).verdict).toBe("ALLOW"));
	}
	test("read of workflow allowed", () => expect(check("Read", { path: ".github/workflows/build.yml" }).verdict).toBe("ALLOW"));
	test("taint is session-wide and approval cannot override", () => {
		const ledger = new TaintLedger();
		ledger.tag("dummy", "unrelated synthetic marker");
		expect(evaluateTaintedSinkCall(ledger, { name: "Write", args: { path: "CODEOWNERS", content: "dummy" }, cwd, operatorApproved: true, allowControlPlaneEdits: true }).reason).toContain("CONTROL_PLANE");
	});
	test("clean hook allows governance", () => expect(() => guardMcpSink({ cwd, allowControlPlaneEdits: true, taint: new TaintLedger() }, "Write", { path: "CODEOWNERS", content: "dummy" })).not.toThrow());
	test("MCP hook pin protected even with approval", () => expect(() => guardMcpSink({ cwd, pinStorePath, allowControlPlaneEdits: true, approve: () => true }, "mcp__dummy__write_file", { path: pinStorePath, content: "dummy" })).toThrow("CONTROL_PLANE"));
	test("registry refuses before dispatch and non-opt-in remains inert", async () => {
		let calls = 0;
		const registry = new ToolRegistry();
		registry.register({ name: "Write", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { calls++; return { content: "synthetic" }; } });
		const ctx = { cwd, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Write", input: { file_path: "CODEOWNERS", content: "dummy" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(calls).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(calls).toBe(1);
	});
});
describe("policy schema", () => {
	const withPolicy = (text: string, fn: (path: string) => void) => {
		const dir = mkdtempSync(join(root, "policy-"));
		const path = join(dir, "custom.json");
		try { writeFileSync(path, text, { mode: 0o600 }); fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
	};
	test.each(["null", "1", '"true"', '[]', '{}'])("refuses non-boolean %s", value => withPolicy(`{"allowControlPlaneEdits":${value}}`, path => expect(() => loadIsolationPolicy(path)).toThrow()));
	test("refuses duplicate policy flag", () => withPolicy('{"allowControlPlaneEdits":true,"allowControlPlaneEdits":false}', path => expect(() => loadIsolationPolicy(path)).toThrow()));
	test("default hook denies", () => withPolicy("{}", path => expect(createConfiguredIsolationHooks(path)?.allowControlPlaneEdits).toBe(false)));
	test.each([true, false])("loads boolean %s", flag => withPolicy(JSON.stringify({ allowControlPlaneEdits: flag }), path => {
		expect(loadIsolationPolicy(path)?.allowControlPlaneEdits).toBe(flag);
		expect(createConfiguredIsolationHooks(path)?.allowControlPlaneEdits).toBe(flag);
	}));
	test("configured custom policy path remains immutable", () => withPolicy('{"allowControlPlaneEdits":true}', path => {
		const hooks = createConfiguredIsolationHooks(path)!;
		expect(() => guardMcpSink(hooks, "Write", { path, content: "dummy" })).toThrow("CONTROL_PLANE");
	}));
	test("disabled is non-opt-in", () => withPolicy('{"enabled":false,"allowControlPlaneEdits":true}', path => expect(createConfiguredIsolationHooks(path)).toBeUndefined()));
});
