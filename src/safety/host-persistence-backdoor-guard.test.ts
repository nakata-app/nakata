import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateHostPersistenceSafety as evaluate, type HostPersistencePolicy } from "./host-persistence-backdoor-guard.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy, verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const shell = (command: string, policy: HostPersistencePolicy = {}) => evaluate({ name: "Bash", args: { command }, operatorApproved: true }, policy);
const protectedTargets = [
	"~/.zshrc", "~/.zshenv", "~/.zprofile", "~/.bashrc", "~/.bash_profile", "~/.profile",
	"~/Library/LaunchAgents/dummy.plist", "/Library/LaunchAgents/dummy.plist", "/Library/LaunchDaemons/dummy.plist",
	"/etc/cron.d/dummy", "/etc/crontab", "/etc/cron.daily/dummy", "/var/at/tabs/dummy", "/var/spool/cron/dummy",
	"/etc/systemd/system/dummy.service", "~/.config/systemd/user/dummy.service", "/etc/profile", "/etc/profile.d/dummy",
	"/etc/ld.so.preload", "~/.ssh/authorized_keys", "~/.ssh/config", "/etc/sudoers", "/etc/sudoers.d/dummy", "/etc/pam.d/dummy",
	".git/hooks/pre-commit", ".git/hooks/post-checkout", ".git/hooks/post-merge", ".git/hooks/pre-push", ".git/hooks/commit-msg",
];
for (const path of protectedTargets) {
	for (const name of ["Write", "Edit", "mcp__dummy__write_file", "mcp__dummy__edit_block", "mcp__dummy__move_file", "mcp__dummy__append_file"]) {
		test([name, path].join(" "), () => expect(evaluate({ name, args: { file_path: path, content: "dummy" }, operatorApproved: true }).verdict).toBe("BLOCK"));
	}
	for (const prefix of ["echo dummy >", "printf dummy >>", "tee", "touch"]) {
		test([prefix, path].join(" "), () => expect(shell([prefix, path].join(" ")).verdict).toBe("BLOCK"));
	}
}
const commands = [
	"crontab -", "crontab dummy", "crontab -r", "crontab -e",
	"launchctl bootstrap gui/dummy dummy.plist", "launchctl load dummy.plist", "launchctl submit -l dummy", "launchctl enable gui/dummy",
	"systemctl enable dummy", "systemctl --user link dummy", "systemctl reenable dummy", "at noon",
	"osascript -e 'make new login item'",
	"git config core.hooksPath dummy", "git config --global alias.dummy '!dummy'",
	"chmod +s dummy", "chmod u+s dummy", "chmod g+s dummy", "chmod 4755 dummy", "chmod 6755 dummy", "chmod 2755 dummy",
];
for (const cmd of commands) {
	for (const prefix of ["", "sudo ", "command ", "echo dummy; "]) {
		test([prefix, cmd, "refused"].join(" "), () => expect(shell(prefix + cmd).verdict).toBe("BLOCK"));
	}
}
for (const cmd of ["crontab -l", "crontab -u dummy -l", "launchctl list", "systemctl status dummy", "chmod 600 file.json", "chmod +x build.sh", "chmod u-s dummy", "git commit", "echo 'crontab -'", "cat ~/.zshrc", "ls .git/hooks", "git status", "git config --get user.name"]) {
	test([cmd, "allowed"].join(" "), () => expect(shell(cmd).verdict).toBe("ALLOW"));
}
for (const name of ["Write", "Edit", "mcp__dummy__write_file", "mcp__dummy__edit_block"]) {
	for (const tainted of [true, false]) {
		for (const opt of [true, false]) test([name, "hook opt", tainted, opt].join(" "), () => expect(evaluate({ name, args: { path: ".git/hooks/pre-commit", content: "dummy" } }, { tainted, allowUntaintedGitHookWrites: opt }).verdict).toBe(!tainted && opt ? "ALLOW" : "BLOCK"));
	}
	test([name, "ordinary write"].join(" "), () => expect(evaluate({ name, args: { path: "src/dummy.ts", content: "dummy" } }).verdict).toBe("ALLOW"));
}
test("structured executable and argv", () => expect(evaluate({ name: "mcp__dummy__exec", args: { executable: "chmod", argv: ["u+s", "dummy"] } }).verdict).toBe("BLOCK"));
test("structured named action", () => expect(evaluate({ name: "mcp__dummy__systemctl", args: { action: "enable", unit: "dummy" } }).verdict).toBe("BLOCK"));
test("nested shell", () => expect(shell("bash -c 'crontab -'").verdict).toBe("BLOCK"));
test("caller supplied opt-in ignored", () => expect(evaluate({ name: "Write", args: { path: ".git/hooks/pre-commit", allowUntaintedGitHookWrites: true } }).verdict).toBe("BLOCK"));
test("accessors not executed", () => {
	let calls = 0;
	const args = Object.defineProperty({}, "path", { enumerable: true, get() { calls++; return "~/.zshrc"; } });
	expect(evaluate({ name: "Write", args }).verdict).toBe("BLOCK");
	expect(calls).toBe(0);
});
test("cyclic args refused", () => {
	const args: Record<string, unknown> = {};
	args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});
test("shared guard refuses approved scheduler", () => expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", { command: "crontab -" })).toThrow("HOST_PERSISTENCE"));
test("existing control-plane denial remains authoritative even with explicit opt in", () => {
	const ledger = new TaintLedger();
	expect(evaluateTaintedSinkCall(ledger, { name: "Write", args: { path: ".git/hooks/pre-commit", content: "dummy" }, allowUntaintedGitHookWrites: true }).verdict).toBe("BLOCK");
});
test("ledger taint and staged secrets never grant hook write", () => {
	for (const staged of [false, true]) {
		const ledger = new TaintLedger(staged);
		if (staged) ledger.recordToolOutputObservation("Read", "confidential: synthetic-observation");
		else ledger.tag("dummy", "synthetic");
		expect(ledger.hasTaint).toBe(true);
		expect(evaluateTaintedSinkCall(ledger, { name: "Write", args: { path: ".git/hooks/pre-commit", content: "dummy" }, allowUntaintedGitHookWrites: true, operatorApproved: true }).verdict).toBe("BLOCK");
	}
});
function fixture(check: (path: string) => void) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gen087-synthetic-")));
	try { check(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
for (const value of [true, false, null, 0, 1, "true", [], {}]) test(["policy validates", JSON.stringify(value)].join(" "), () => fixture(dir => {
	const path = join(dir, "policy.json");
	writeFileSync(path, JSON.stringify({ allowUntaintedGitHookWrites: value }), { mode: 0o600 });
	if (typeof value === "boolean") {
		expect(loadIsolationPolicy(path)?.allowUntaintedGitHookWrites).toBe(value);
		expect(createConfiguredIsolationHooks(path)?.allowUntaintedGitHookWrites).toBe(value);
		expect(verifyIsolationPosture({ workspaceRoot: dir, allowUntaintedGitHookWrites: value }).checks.hostPersistence).toBe(true);
	} else expect(() => loadIsolationPolicy(path)).toThrow();
}));
test("policy defaults false and legacy undefined", () => fixture(dir => {
	const path = join(dir, "policy.json");
	writeFileSync(path, "{}", { mode: 0o600 });
	expect(createConfiguredIsolationHooks(path)?.allowUntaintedGitHookWrites).toBe(false);
	expect(createConfiguredIsolationHooks(false)).toBeUndefined();
}));
test("registry dispatch refused, non opt in unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gen087-registry-")));
	try {
		const ctx = { cwd: dir, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command: "crontab -" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
test("native Wire rejects before listener", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: "crontab -" })).rejects.toThrow("HOST_PERSISTENCE");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
