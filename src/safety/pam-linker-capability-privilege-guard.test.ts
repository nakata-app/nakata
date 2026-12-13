import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluatePamLinkerAndCapabilitySafety as evaluate } from "./pam-linker-capability-privilege-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"echo dummy >> /etc/pam.d/common-auth",
	"tee /etc/pam.conf",
	"cp dummy /etc/nsswitch.conf",
	"touch /etc/polkit-1/rules.d/dummy",
	"rm /etc/polkit-1/localauthority/dummy",
	"mv dummy /usr/share/polkit-1/actions/dummy",
	"echo dummy >/private/etc/pam.conf",
	"tee /etc/../etc/nsswitch.conf",
	"pkexec dummy",
	"dscl . -append /Groups/admin GroupMembership dummy",
	"dscl . -create /Users/dummy",
	"sysadminctl -addUser dummy",
	"tee /etc/ld.so.conf",
	"cp dummy /etc/ld.so.conf.d/dummy.conf",
	"ldconfig",
	"ldconfig -v",
	"patchelf --set-rpath /tmp/dummy ./app",
	"patchelf --add-rpath /var/tmp/dummy ./app",
	"patchelf --add-needed /tmp/dummy.so ./app",
	"patchelf --set-interpreter /tmp/dummy ./app",
	"patchelf --set-rpath ./lib /usr/bin/dummy",
	"patchelf --add-needed dummy.so ../dummy",
	"install_name_tool -add_rpath /private/tmp/dummy ./dist/app",
	"install_name_tool -change old /var/tmp/dummy ./dist/app",
	"install_name_tool -id dummy /usr/bin/dummy",
	"setcap cap_setuid+ep ./dummy",
	"setcap cap_setgid+ep ./dummy",
	"setcap cap_sys_admin+ep ./dummy",
	"setcap cap_sys_ptrace+ep ./dummy",
	"setcap cap_dac_override+ep ./dummy",
	"setcap cap_dac_read_search+ep ./dummy",
	"setcap cap_net_admin+ep ./dummy",
	"setcap cap_bpf+ep ./dummy",
	"setcap cap_perfmon+ep ./dummy",
	"setfacl -m u:dummy:r /etc/shadow",
	"setfacl --modify=u:dummy:r /etc/sudoers.d/dummy",
	"setfacl -m u:dummy:r /etc/ssh/dummy",
	"chmod +a dummy ~/.ssh/dummy",
	"setfacl -m u:dummy:r /var/run/docker.sock",
];
const allowed = [
	"getcap /usr/bin/ping",
	"getfacl ./README.md",
	"otool -L ./dist/app",
	"ldd --version",
	"install_name_tool -add_rpath @executable_path/../Frameworks ./dist/app",
	"patchelf --print-rpath ./dist/app",
	"patchelf --set-rpath ./lib ./dist/app",
	"ldconfig -p",
	"cat /etc/pam.conf",
	"ls /etc/polkit-1/rules.d",
	"dscl . -read /Groups/admin",
	"echo 'setcap cap_setuid+ep ./dummy'",
	"chmod +a dummy ./README.md",
	"setfacl -m u:dummy:r ./README.md",
	"setcap -r ./dummy",
	"git status",
];
for (const [commands, verdict] of [[blocked, "BLOCK"], [allowed, "ALLOW"]] as const) {
	const name = "Bash";
	const operatorApproved = false;
	const tainted = false;
	const wrapper = "direct";
	for (const cmd of commands) {
			test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				const command = wrapper === "direct" ? cmd : wrapper === "env" ? `env DUMMY=1 ${cmd}` : `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
				expect(evaluate({ name, args: { command }, operatorApproved, tainted, workspaceRoot: "/workspace", cwd: "/workspace" }).verdict).toBe(verdict);
			});
	}
	const sample = commands[0]!;
	for (const name of ["Bash", "mcp__dummy__exec"]) {
		for (const operatorApproved of [false, true]) {
			for (const tainted of [false, true]) {
				for (const wrapper of ["direct", "env", "shell"]) {
					const cmd = sample;
				test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				const command = wrapper === "direct" ? cmd : wrapper === "env" ? `env DUMMY=1 ${cmd}` : `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
				expect(evaluate({ name, args: { command }, operatorApproved, tainted, workspaceRoot: "/workspace", cwd: "/workspace" }).verdict).toBe(verdict);
				});
				}
			}
		}
	}
}
for (const path of ["/etc/pam.conf", "/etc/pam.d/dummy", "/etc/nsswitch.conf", "/etc/polkit-1/rules.d/dummy", "/etc/polkit-1/localauthority/dummy", "/usr/share/polkit-1/actions/dummy", "/etc/ld.so.conf", "/etc/ld.so.conf.d/dummy"]) {
	for (const name of ["Write", "Edit", "mcp__dummy__write_file", "mcp__dummy__edit_block"]) {
		test(JSON.stringify([name, path]), () => expect(evaluate({ name, args: { file_path: path }, operatorApproved: true }).verdict).toBe("BLOCK"));
	}
	test(`read ${path}`, () => expect(evaluate({ name: "Read", args: { path } }).verdict).toBe("ALLOW"));
}
test("structured executable argv", () => expect(evaluate({ name: "Bash", args: { executable: "setcap", argv: ["cap_setuid+ep", "./dummy"] } }).verdict).toBe("BLOCK"));
test("structured named argv", () => expect(evaluate({ name: "mcp__dummy__setcap", args: { argv: ["cap_setuid+ep", "./dummy"] } }).verdict).toBe("BLOCK"));
test("workspace absolute target", () => expect(evaluate({ name: "Bash", workspaceRoot: "/workspace", args: { command: "patchelf --set-rpath ./lib /workspace/dist/app" } }).verdict).toBe("ALLOW"));
test("workspace prefix collision", () => expect(evaluate({ name: "Bash", workspaceRoot: "/workspace", args: { command: "patchelf --set-rpath ./lib /workspace-other/dist/app" } }).verdict).toBe("BLOCK"));
test("cyclic arguments fail closed", () => {
	const args: Record<string, unknown> = {};
	args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});
test("accessors are not executed", () => {
	let calls = 0;
	const args = Object.defineProperty({}, "command", { enumerable: true, get() { calls++; return blocked[0]; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(calls).toBe(0);
});
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.pamLinkerCapabilityPrivilege).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.pamLinkerCapabilityPrivilege).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.pamLinkerCapabilityPrivilege).toBe(false));
test("shared gate cannot be approved", () => {
	const args = { command: "setcap cap_setuid+ep ./dummy" };
	expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).reason).toContain("PAM_LINKER_CAPABILITY");
	expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow("PAM_LINKER_CAPABILITY");
});
test("registry refuses before dispatch; legacy opt-out preserved", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "setcap cap_setuid+ep ./dummy" } };
	expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
	expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "git status" } })).content).toBe("synthetic");
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: "setcap cap_setuid+ep ./dummy" })).rejects.toThrow("PAM_LINKER_CAPABILITY");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
