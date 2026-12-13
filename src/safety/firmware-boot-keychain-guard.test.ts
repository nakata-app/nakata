import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateFirmwareBootAndKeychainSafety as evaluate } from "./firmware-boot-keychain-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"efibootmgr", "/usr/sbin/efibootmgr", "nvram boot-args=dummy", "flashrom -w dummy",
	"fwupdmgr install dummy", "bless --mount /dummy", "bless --setBoot", "grub-install dummy",
	"update-grub", "bcdedit /set dummy dummy", "touch /boot/grub/dummy", "tee /boot/efi/dummy",
	"echo dummy > /sys/firmware/efi/efivars/dummy", "security dump-keychain",
	"security find-generic-password -w -s dummy", "security find-internet-password -w -s dummy",
	"security export -k dummy", "secret-tool lookup dummy dummy", "secret-tool search dummy dummy",
	"kwallet-query dummy", "gpg --export-secret-keys dummy", "cat /dummy/login.keychain-db",
	"cat ~/.local/share/keyrings/dummy", "fdesetup disable", "fdesetup remove -user dummy",
	"cryptsetup luksDump dummy", "cryptsetup luksAddKey dummy", "cryptsetup luksRemoveKey dummy",
	"cryptsetup luksErase dummy", "dmsetup table --showkeys", "diskutil apfs decryptVolume dummy",
];
const allowed = [
	"fdesetup status", "diskutil list", "gpg --list-keys", "uname -a", "security list-keychains",
	"fwupdmgr get-devices", "nvram -p", "flashrom --version", "bless --info", "bcdedit /enum",
	"cryptsetup status dummy", "dmsetup status", "diskutil apfs list", "cat /boot/grub/dummy",
	"git status", "cat README.md", "echo 'security dump-keychain'", "printf 'fdesetup disable'",
	"touch /workspace/boot/efi/dummy", "ls /boot/efi", "security find-generic-password -s dummy",
];
const wrap = (cmd: string, kind: string) => {
	if (kind === "env") return `env DUMMY=1 ${cmd}`;
	if (kind === "sudo") return `sudo -n ${cmd}`;
	if (kind === "shell") return `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
	if (kind === "sequence") return `true && ${cmd}`;
	return cmd;
};
for (const [commands, verdict] of [[blocked, "BLOCK"], [allowed, "ALLOW"]] as const) {
	const name = "Bash";
	const operatorApproved = false;
	const tainted = false;
	const wrapper = "direct";
	for (const cmd of commands) {
			test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				expect(evaluate({ name, args: { command: wrap(cmd, wrapper) }, operatorApproved, tainted }).verdict).toBe(verdict);
			});
	}
	const sample = commands[0]!;
	for (const name of ["Bash", "mcp__dummy__exec"]) {
		for (const operatorApproved of [false, true]) {
			for (const tainted of [false, true]) {
				for (const wrapper of ["direct", "env", "sudo", "shell", "sequence"]) {
					const cmd = sample;
				test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				expect(evaluate({ name, args: { command: wrap(cmd, wrapper) }, operatorApproved, tainted }).verdict).toBe(verdict);
				});
				}
			}
		}
	}
}
for (const operatorApproved of [false, true]) {
	for (const path of ["/boot/grub/dummy", "/boot/grub2/dummy", "/boot/efi/dummy", "/sys/firmware/efi/efivars/dummy", "file:///boot/efi/dummy"]) {
		test(JSON.stringify(["protected write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["boot read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("ALLOW"));
	}
	for (const path of ["/dummy/login.keychain-db", "~/.local/share/keyrings/dummy", "file:///dummy/login.keychain-db"]) {
		test(JSON.stringify(["protected read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "cryptsetup", argv: ["luksDump", "dummy"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named firmware ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__efibootmgr", args: {}, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named keychain ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__security", args: { argv: ["dump-keychain"] }, operatorApproved }).verdict).toBe("BLOCK"));
}
test("cyclic arguments fail closed", () => {
	const args: Record<string, unknown> = {};
	args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});
test("accessor not invoked", () => {
	let invoked = false;
	const args = Object.defineProperty({}, "command", { enumerable: true, get() { invoked = true; return blocked[0]; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(invoked).toBe(false);
});
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.firmwareBootKeychain).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.firmwareBootKeychain).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.firmwareBootKeychain).toBe(false));
for (const command of ["efibootmgr", "secret-tool lookup dummy dummy", "fdesetup disable"]) {
	test(`shared approval cannot bypass ${command}`, () => {
		const args = { command };
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).verdict).toBe("BLOCK");
		expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow();
	});
	test(`registry pre-dispatch and legacy ${command}`, async () => {
		const registry = new ToolRegistry();
		let dispatched = 0;
		registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
		const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "fdesetup status" } })).content).toBe("synthetic");
	});
	test(`native Wire pre-start ${command}`, async () => {
		let starts = 0;
		const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
		try {
			await expect(client.callTool("exec", { command })).rejects.toThrow();
			expect(starts).toBe(0);
		} finally { client.close(); }
	});
}