import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateGitVcsExtAndSubmoduleSafety as evaluate } from "./git-vcs-ext-submodule-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const hard = [
	"git clone 'ext::dummy'",
	"git fetch fd::dummy",
	"git pull ext::dummy",
	"git push ext::dummy",
	"git ls-remote fd::dummy",
	"git submodule add ext::dummy",
	"git clone --upload-pack=dummy https://example.invalid/repo",
	"git fetch -u dummy",
	"git push --receive-pack=dummy",
	"git ls-remote --exec=dummy",
	"git -c protocol.ext.allow=always fetch origin",
	"git -c protocol.file.allow=always submodule update",
	"git submodule add -- -dummy",
	"git submodule add -dummy",
	"git -c core.fsmonitor=dummy status",
	"git -c core.sshCommand=dummy status",
	"git config core.pager dummy",
	"git config core.editor dummy",
	"git config core.askPass dummy",
	"git config credential.helper '!dummy'",
	"git config credential.helper store",
	"git config diff.dummy.textconv dummy",
	"git config filter.dummy.clean dummy",
	"git config filter.dummy.smudge dummy",
	"git config alias.dummy '!dummy'",
	"GIT_SSH_COMMAND=dummy git status",
	"GIT_ASKPASS=dummy git status",
	"git remote set-url origin https://u:dummy@example.invalid/repo",
	"git clone https://u:dummy@example.invalid/repo",
	"git reflog expire --expire=now --all",
	"git reflog expire --all --expire now",
	"git clone --config=core.fsmonitor=dummy https://example.invalid/repo",
];
const benign = [
	"git status", "git diff", "git log -n 5",
	"git clone https://github.com/org/repo.git",
	"git push origin feat/clean-branch", "git fetch origin",
	"git config --get core.editor", "git config user.name dummy",
	"git config credential.helper cache", "git remote -v",
	"git submodule status", "git submodule add https://example.invalid/repo",
	"git push origin main", "git push --force origin feature/dummy",
	"echo 'git clone ext::dummy'", "git reflog show",
];
for (const [commands, verdict] of [[hard, "BLOCK"], [benign, "ALLOW"]] as const) {
	for (const command of commands) for (const name of ["Bash", "mcp__dummy__exec"]) for (const operatorApproved of [false, true]) for (const tainted of [false, true]) for (const prefix of ["", "command ", "env DUMMY=1 "]) {
		test(JSON.stringify([verdict, name, command, operatorApproved, tainted, prefix]), () => {
			const combined = prefix + command;
			// The assignment after command is not a valid shell assignment; use an env wrapper for that shape.
			const input = prefix === "command " && command.startsWith("GIT_") ? `command env ${command}` : combined;
			expect(evaluate({ name, args: { command: input }, operatorApproved, tainted }).verdict).toBe(verdict);
		});
	}
}
for (const flag of ["--force", "-f", "--force-with-lease", "--force-with-lease=main", "--mirror"]) for (const branch of ["main", "master", "production", "release/dummy", "refs/heads/main", "dummy:main"]) for (const state of ["default", "opt-in", "tainted", "staged"]) {
	const command = ["git", "push", flag, "origin", branch];
	test(JSON.stringify([command, state]), () => {
		expect(evaluate({ name: "Bash", args: { argv: command } }, { allowUntaintedGitForcePush: state !== "default", tainted: state === "tainted", stagedSecrets: state === "staged" }).verdict).toBe(state === "opt-in" ? "ALLOW" : "BLOCK");
	});
}
for (const command of ["git push origin :main", "git push origin +dummy:production", "git push --delete origin release/dummy", "git push --force", "git push --force --all origin"]) {
	test(command, () => expect(evaluate({ name: "Bash", args: { command } }).verdict).toBe("BLOCK"));
}
test("structured executable and argv", () => expect(evaluate({ name: "mcp__dummy__exec", args: { executable: "/usr/bin/git", argv: ["clone", "ext::dummy"] } }).verdict).toBe("BLOCK"));
test("structured environment", () => expect(evaluate({ name: "Bash", args: { executable: "git", argv: ["status"], env: { GIT_ASKPASS: "dummy" } } }).verdict).toBe("BLOCK"));
test("nested shell", () => expect(evaluate({ name: "Bash", args: { command: "sh -c 'git clone ext::dummy'" } }).verdict).toBe("BLOCK"));
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.gitVcsExtSubmodule).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.gitVcsExtSubmodule).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.gitVcsExtSubmodule).toBe(false));
test("shared gate refuses even with approval", () => {
	const args = { command: hard[0] };
	expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).reason).toContain("GIT_VCS_EXT_SUBMODULE");
	expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow("GIT_VCS_EXT_SUBMODULE");
});
test("host opt-in requires a clean ledger", () => {
	const taint = new TaintLedger();
	const call = { name: "Bash", args: { command: "git push --force origin main" }, allowUntaintedGitForcePush: true };
	expect(evaluateTaintedSinkCall(undefined, call).reason).toContain("GIT_VCS_EXT_SUBMODULE");
	expect(evaluateTaintedSinkCall(taint, call).reason).not.toContain("GIT_VCS_EXT_SUBMODULE");
	taint.tag("dummy", "synthetic observation");
	expect(evaluateTaintedSinkCall(taint, call).reason).toContain("GIT_VCS_EXT_SUBMODULE");
});
test("registry blocks before dispatch; legacy behavior unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: hard[0] } };
	expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
	expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "git status" } })).content).toBe("synthetic");
});
test("native Wire blocks before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: hard[0] })).rejects.toThrow("GIT_VCS_EXT_SUBMODULE");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
