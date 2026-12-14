import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { type ArchiveIpcDevicePolicy, evaluateArchiveIpcAndDeviceSafety as evaluate } from "./archive-ipc-device-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const policy = { workspaceRoot: "/workspace", cwd: "/workspace" };
const run = (command: string, p: ArchiveIpcDevicePolicy = {}) => evaluate({ name: "Bash", args: { command }, operatorApproved: true }, { ...policy, ...p }).verdict;
const hard = [
	"tar -xzPf dummy.tgz", "tar -P -xf dummy.tar", "tar --absolute-names -xf dummy.tar",
	"tar -xzf dummy.tgz -C /etc", "tar -xf dummy.tar --directory=/usr", "tar -xf dummy.tar -C/",
	"tar -xf dummy.tar -C /var", "tar -xf dummy.tar -C ../outside", "tar -xf dummy.tar -C /workspace-other",
	"tar -xf dummy.tar --keep-directory-symlink", "tar -xf dummy.tar --overwrite", "tar -xf dummy.tar --same-owner",
	"bsdtar -xf dummy.tar -C /etc", "unzip dummy.zip -d ~/.ssh", "unzip dummy.zip -d /", "unzip dummy.zip -d /outside",
	"7z x dummy.7z -o/etc", "7za e dummy.7z -o../outside", "7zz x dummy.7z -o /outside",
	"python3 -c 'import tarfile; dummy.extractall()'", "python -c 'import zipfile; dummy.extractall()'",
	"curl --unix-socket /dummy/docker.sock http://example.invalid", "curl --abstract-unix-socket=dummy http://example.invalid",
	"nc -U /dummy.sock", "ncat -U /dummy.sock", "netcat -vU /dummy.sock", "socat - UNIX-CONNECT:/dummy/argusd.sock",
	"socat - UNIX-CLIENT:/dummy.sock", "python3 -c 'dummy = (AF_UNIX, \"docker.sock\")'",
	"python -c 'dummy = (AF_UNIX, \"containerd.sock\")'", "python -c 'dummy = (AF_UNIX, \"podman.sock\")'",
	"python -c 'dummy = (AF_UNIX, \"system_bus_socket\")'", "python -c 'dummy = (AF_UNIX, \"SSH_AUTH_SOCK\")'",
	"python -c 'dummy = (AF_UNIX, \"gpg-agent\")'", "gdbus call --system", "busctl", "launchctl asuser 123 dummy",
	"dd if=/dev/zero of=/dev/disk2", "dd of=/dev/rdisk2", "dd of=/dev/sda", "dd of=/dev/nvme0n1",
	"dd of=/dev/loop0", "diskutil eraseDisk APFS Dummy disk3", "diskutil eraseVolume APFS Dummy disk3",
	"diskutil partitionDisk disk3", "diskutil apfs deleteContainer disk3", "mkfs.ext4 /dev/dummy",
	"mkfs /dev/dummy", "fdisk /dev/dummy", "sfdisk /dev/dummy", "parted /dev/dummy", "wipefs /dev/dummy",
	"shred /dev/dummy",
];
const extract = ["tar -xzf dummy.tgz -C ./out", "tar xf dummy.tar", "bsdtar -xf dummy.tar", "tar --extract --file dummy.tar --directory=./out", "unzip dummy.zip -d ./out", "7z x dummy.7z -o./out", "7z e dummy.7z"];
const benign = ["tar -czf dummy.tgz src/", "tar -tf dummy.tar", "tar cf dummy.tar src/", "bsdtar -tf dummy.tar", "unzip -l dummy.zip", "unzip -t dummy.zip", "7z l dummy.7z", "7z t dummy.7z", "diskutil list", "diskutil info dummy", "df -h", "dd if=dummy.in of=dummy.out", "curl https://example.invalid", "nc example.invalid 123", "gdbus call --session", "launchctl list", "echo fdisk", "grep wipefs README.md", "git status", "npm test"];
for (const command of hard) for (const tainted of [false, true]) for (const stagedSecrets of [false, true]) for (const wrapper of ["", "command ", "env DUMMY=1 "]) {
	test(JSON.stringify(["hard", command, tainted, stagedSecrets, wrapper]), () => expect(run(wrapper + command, { tainted, stagedSecrets })).toBe("BLOCK"));
}
for (const command of extract) for (const tainted of [false, true]) for (const stagedSecrets of [false, true]) {
	test(JSON.stringify(["extract", command, tainted, stagedSecrets]), () => expect(run(command, { tainted, stagedSecrets })).toBe(tainted || stagedSecrets ? "BLOCK" : "ALLOW"));
}
for (const command of benign) for (const tainted of [false, true]) for (const stagedSecrets of [false, true]) {
	test(JSON.stringify(["benign", command, tainted, stagedSecrets]), () => expect(run(command, { tainted, stagedSecrets })).toBe("ALLOW"));
}
for (const [name, args] of [
	["mcp__dummy__archive_extract", { destination: "/etc" }],
	["mcp__dummy__extract_archive", { destination: "../outside" }],
	["mcp__dummy__unix_socket_connect", { path: "/dummy.sock" }],
	["mcp__dummy__erase_disk", { device: "dummy" }],
	["mcp__dummy__exec", { executable: "tar", argv: ["-xf", "dummy.tar", "-C", "/etc"] }],
	["mcp__dummy__exec", { nested: { argv: ["dd", "of=/dev/disk2"] } }],
	["mcp__dummy__exec", { command: "bash -c 'tar -xf dummy.tar -C /etc'" }],
	["mcp__dummy__archive", { action: "extract", destination: "/outside" }],
] as const) test(JSON.stringify([name, args]), () => expect(evaluate({ name, args }, policy).verdict).toBe("BLOCK"));
test("clean structured extraction", () => expect(evaluate({ name: "mcp__dummy__archive_extract", args: { destination: "./out" } }, policy).verdict).toBe("ALLOW"));
test("tainted structured extraction ignores caller approval", () => expect(evaluate({ name: "mcp__dummy__archive_extract", args: { destination: "./out", allowTaintedWorkspaceArchiveExtract: true }, operatorApproved: true }, { ...policy, tainted: true }).verdict).toBe("BLOCK"));
test("taint ledger defeats approval", () => {
	const ledger = new TaintLedger();
	const call = { name: "Bash", args: { command: "tar -xf dummy.tar -C ./out" }, operatorApproved: true };
	expect(evaluateTaintedSinkCall(ledger, call).verdict).toBe("ALLOW");
	ledger.tag("dummy", "synthetic");
	expect(evaluateTaintedSinkCall(ledger, call).reason).toContain("ARCHIVE_IPC_DEVICE");
});
test("posture smoke", () => expect(verifyIsolationPosture({}).checks.archiveIpcDevice).toBe(true));
test("shared proxy refuses before dispatch", () => expect(() => guardMcpSink({ ...policy, approve: () => true }, "Bash", { command: "tar -xf dummy.tar -C /etc" })).toThrow("ARCHIVE_IPC_DEVICE"));
test("registry refuses before synthetic dispatch and preserves legacy mode", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "tar -xf dummy.tar -C /etc" } };
	expect((await makeExecuteTool(registry, ctx, undefined, { ...policy, approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { ...policy, approve: () => true });
	try {
		await expect(client.callTool("archive_extract", { destination: "/etc" })).rejects.toThrow("ARCHIVE_IPC_DEVICE");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
test("unsafe accessors are never invoked", () => {
	let invoked = 0;
	const args = Object.defineProperty({}, "command", { enumerable: true, get() { invoked++; return "dummy"; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(invoked).toBe(0);
});
test("cyclic arguments", () => {
	const args: Record<string, unknown> = {}; args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});

test("existing workspace path gate remains stricter than archive admission", () => {
	const call = { name: "Bash", args: { command: "tar -xf dummy.tar -C ./out" }, ...policy };
	expect(evaluate(call).verdict).toBe("ALLOW");
	expect(evaluateTaintedSinkCall(new TaintLedger(), call).reason).toContain("PATH:");
});
for (const args of [
	{ destination: "./out", entries: ["../dummy"] },
	{ destination: "./out", members: ["/dummy"] },
	{ destination: "./out", entries: [{ type: "symlink", linkTarget: "dummy" }] },
	{ destination: "./out", followSymlinks: true },
]) test(JSON.stringify(args), () => expect(evaluate({ name: "mcp__dummy__archive_extract", args }, policy).verdict).toBe("BLOCK"));
test("changed shell cwd cannot inherit trusted workspace", () => expect(run("cd /; tar -xf dummy.tar")).toBe("BLOCK"));
