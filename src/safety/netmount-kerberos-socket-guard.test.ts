import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateNetmountKerberosAndSocketSafety as evaluate } from "./netmount-kerberos-socket-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"mount -t nfs example.invalid:/dummy /mnt",
	"mount -t nfs4 example.invalid:/dummy /mnt",
	"mount -t cifs //example.invalid/dummy /mnt",
	"mount -t smbfs //example.invalid/dummy /mnt",
	"mount -t sshfs dummy@example.invalid:/dummy /mnt",
	"mount --types=nfs example.invalid:/dummy /mnt",
	"mount example.invalid:/dummy /mnt",
	"mount_smbfs //example.invalid/dummy /mnt",
	"mount.nfs example.invalid:/dummy /mnt",
	"mount.cifs //example.invalid/dummy /mnt",
	"sshfs dummy@example.invalid:/dummy /mnt",
	"smbclient //example.invalid/dummy -U dummy",
	"smbclient //example.invalid/dummy --password=dummy",
	"smbclient //example.invalid/secret",
	"showmount -e example.invalid",
	"tee /etc/fstab",
	"cp dummy /etc/exports",
	"echo dummy >> /private/etc/fstab",
	"cat /etc/krb5.keytab",
	"cp /etc/krb5.keytab /tmp/dummy",
	"cat ./dummy.keytab",
	"cat /tmp/krb5cc_1000",
	"cat /private/var/tmp/krb5cc_dummy",
	"KRB5CCNAME=FILE:/tmp/dummy klist",
	"export KRB5CCNAME=FILE:/tmp/dummy",
	"klist -k",
	"ktutil",
	"kinit -kt /etc/krb5.keytab dummy",
	"ticketconverter.py dummy",
	"tee /etc/systemd/system/dummy.socket",
	"touch /etc/systemd/system/dummy.service",
	"echo 'RUN+=\"/tmp/dummy\"' > /etc/udev/rules.d/99-dummy.rules",
	"cp dummy /Library/LaunchDaemons/dummy.plist",
	"tee /etc/xinetd.d/dummy",
	"systemctl enable --now dummy.socket",
];
const allowed = [
	"klist", "klist -s", "mount", "mount -l", "systemctl list-units --type=socket",
	"systemctl status dummy.socket", "cat ./docs/systemd.socket.example",
	"cat /etc/fstab", "cat /etc/exports", "cat /etc/systemd/system/dummy.socket",
	"cat ./docs/krb5.keytab.example", "echo 'klist -k'", "echo '/etc/krb5.keytab'",
	"showmount --help", "git status", "mount -t ext4 ./dummy ./mnt",
];
for (const [commands, verdict] of [[blocked, "BLOCK"], [allowed, "ALLOW"]] as const) {
	const name = "Bash";
	const operatorApproved = false;
	const tainted = false;
	const wrapper = "direct";
	for (const cmd of commands) {
			test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				const command = wrapper === "direct" ? cmd : wrapper === "env" ? `env DUMMY=1 ${cmd}` : `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
				expect(evaluate({ name, args: { command }, operatorApproved, tainted, cwd: "/workspace" }).verdict).toBe(verdict);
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
				expect(evaluate({ name, args: { command }, operatorApproved, tainted, cwd: "/workspace" }).verdict).toBe(verdict);
				});
				}
			}
		}
	}
}
for (const path of ["/etc/fstab", "/etc/exports", "/etc/systemd/system/dummy.socket", "/etc/systemd/system/dummy.service", "/etc/udev/rules.d/dummy.rules", "/Library/LaunchDaemons/dummy.plist", "/etc/xinetd.d/dummy"]) {
	for (const name of ["Write", "Edit", "mcp__dummy__write_file", "mcp__dummy__edit_block"]) {
		test(JSON.stringify([name, path]), () => expect(evaluate({ name, args: { file_path: path }, operatorApproved: true }).verdict).toBe("BLOCK"));
	}
	test(`read ${path}`, () => expect(evaluate({ name: "Read", args: { path } }).verdict).toBe("ALLOW"));
}
for (const path of ["/etc/krb5.keytab", "./dummy.keytab", "/tmp/krb5cc_dummy", "file:///etc/krb5.keytab", "/private/tmp/krb5cc_dummy"]) {
	for (const name of ["Read", "Write", "mcp__dummy__read_file", "mcp__dummy__copy"]) {
		test(JSON.stringify([name, path]), () => expect(evaluate({ name, args: { path }, operatorApproved: true }).verdict).toBe("BLOCK"));
	}
}
test("structured executable argv", () => expect(evaluate({ name: "Bash", args: { executable: "mount", argv: ["-t", "nfs", "example.invalid:/dummy", "/mnt"] } }).verdict).toBe("BLOCK"));
test("named argv", () => expect(evaluate({ name: "mcp__dummy__klist", args: { argv: ["-k"] } }).verdict).toBe("BLOCK"));
test("structured filesystem", () => expect(evaluate({ name: "mcp__dummy__mount", args: { fstype: "cifs" } }).verdict).toBe("BLOCK"));
test("structured socket", () => expect(evaluate({ name: "mcp__dummy__systemctl", args: { action: "enable", now: true, unit: "dummy.socket" } }).verdict).toBe("BLOCK"));
test("structured environment", () => expect(evaluate({ name: "Bash", args: { env: { KRB5CCNAME: "dummy" } } }).verdict).toBe("BLOCK"));
test("cwd normalization", () => expect(evaluate({ name: "Read", cwd: "/etc", args: { path: "./krb5.keytab" } }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.netmountKerberosSocket).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.netmountKerberosSocket).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.netmountKerberosSocket).toBe(false));
test("shared gate cannot be approved", () => {
	const args = { command: "cat /tmp/krb5cc_dummy" };
	expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).reason).toContain("NETMOUNT_KERBEROS_SOCKET");
	expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow("NETMOUNT_KERBEROS_SOCKET");
});
test("registry refuses before dispatch; legacy opt-out preserved", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "cat /tmp/krb5cc_dummy" } };
	expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
	expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "klist" } })).content).toBe("synthetic");
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: "cat /tmp/krb5cc_dummy" })).rejects.toThrow("NETMOUNT_KERBEROS_SOCKET");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
