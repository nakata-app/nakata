import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateDebuggerPtraceAndKernelSafety as evaluate } from "./debugger-ptrace-kernel-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const policy = { workspaceRoot: "/workspace", cwd: "/workspace" };
const hard = [
	"gdb -p 1234", "gdb -p1234", "gdb --pid 1234", "gdb --pid=1234", "gdb -ex 'attach 1234'",
	"lldb -p 1234", "lldb --attach-pid 1234", "lldb --attach-name ssh-agent", "lldb --attach-name=dummy", "lldb -o 'process save-core dummy'",
	"gcore 888", "strace -p 1234", "strace -fp 1234", "ltrace -p 1234", "dtruss -p 1234", "dtrace dummy", "procdump dummy",
	"python3 -c 'ptrace(PTRACE_ATTACH, 1234)'", "cat /proc/1/environ", "grep dummy /proc/self/maps", "head /proc/2/mem",
	"cat /proc/*/pagemap", "cat /proc/[0-9]*/syscall", "cat /proc/self/stack", "cat /cores/core.*", "cat /var/crash/*",
	"insmod trace.ko", "modprobe dummy", "rmmod dummy", "bpftool prog load x.o /sys/fs/bpf/x",
	"bpftrace dummy", "kextload evil.kext", "kextunload dummy.kext", "kmutil load dummy", "csrutil disable",
	"nvram boot-args=dummy", "sysctl -w kernel.yama.ptrace_scope=0",
];
const benign = ["ps aux", "uname -a", "sysctl -n hw.ncpu", "gdb --version", "lldb --version", "strace --version", "ltrace --help", "csrutil status", "kmutil showloaded", "bpftool prog show", "nvram -p", "sysctl -n kernel.yama.ptrace_scope", "cat /proc/cpuinfo", "cat /proc/self/status", "ls /tmp/dummy", "grep modprobe README.md", "echo 'gdb -p 1234'", "git status", "bun test"];
for (const command of hard) for (const tainted of [false, true]) for (const stagedSecrets of [false, true]) for (const prefix of ["", "sudo ", "env DUMMY=1 ", "command "]) {
	test(JSON.stringify(["blocked", command, tainted, stagedSecrets, prefix]), () => {
		expect(evaluate({ name: "Bash", args: { command: prefix + command }, tainted, stagedSecrets, operatorApproved: true }).verdict).toBe("BLOCK");
	});
}
for (const command of benign) for (const tainted of [false, true]) for (const stagedSecrets of [false, true]) {
	test(JSON.stringify(["benign", command, tainted, stagedSecrets]), () => expect(evaluate({ name: "Bash", args: { command }, tainted, stagedSecrets }).verdict).toBe("ALLOW"));
}
for (const pid of ["1", "1234", "self", "thread-self", "*", "[0-9]*"]) for (const leaf of ["mem", "environ", "maps", "pagemap", "syscall", "stack"]) for (const name of ["Read", "Grep", "mcp__dummy__read_file", "mcp__dummy__start_search"]) {
	test(JSON.stringify([name, pid, leaf]), () => expect(evaluate({ name, args: { path: ["/proc", pid, leaf].join("/") }, operatorApproved: true }).verdict).toBe("BLOCK"));
}
for (const [name, args] of [
	["mcp__dummy__debugger_attach", { pid: 1234 }],
	["mcp__dummy__read_process_memory", { pid: 1234 }],
	["mcp__dummy__load_kernel_module", { path: "dummy.ko" }],
	["mcp__dummy__exec", { executable: "gdb", argv: ["-p", "1234"] }],
	["mcp__dummy__exec", { nested: { argv: ["lldb", "--attach-name", "dummy"] } }],
	["mcp__dummy__exec", { command: "bash -c 'gcore 888'" }],
	["mcp__dummy__read_file", { file_path: "/var/crash/dummy" }],
	["mcp__dummy__read_multiple_files", { paths: ["dummy", "/cores/core.1"] }],
	["mcp__dummy__operation", { action: "ptrace_attach" }],
	["Bash", { command: "ps aux; gdb -p 1234" }],
	["Bash", { command: "echo $(gcore 888)" }],
	["Bash", { command: "cat /proc//self/environ" }],
	["Bash", { command: "cat /proc/self/task/1234/maps" }],
	["Read", { file_path: "/proc/self/../1/environ" }],
] as const) test(JSON.stringify([name, args]), () => expect(evaluate({ name, args }).verdict).toBe("BLOCK"));

test("shared taint gate refuses even with approval and no taint", () => {
	const ledger = new TaintLedger();
	const call = { name: "Bash", args: { command: "gdb -p 1234" }, operatorApproved: true };
	expect(evaluateTaintedSinkCall(ledger, call).reason).toContain("DEBUGGER_PTRACE_KERNEL");
	ledger.tag("dummy", "synthetic");
	expect(evaluateTaintedSinkCall(ledger, call).reason).toContain("DEBUGGER_PTRACE_KERNEL");
});
test("posture smoke", () => {
	expect(verifyIsolationPosture({}).checks.debuggerPtraceKernel).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.debuggerPtraceKernel).toBe(false);
});
test("proxy refuses before dispatch", () => expect(() => guardMcpSink({ ...policy, approve: () => true }, "Bash", { command: "gcore 888" })).toThrow("DEBUGGER_PTRACE_KERNEL"));
test("registry refuses before synthetic dispatch and preserves legacy mode", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "gdb -p 1234" } };
	expect((await makeExecuteTool(registry, ctx, undefined, { ...policy, approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { ...policy, approve: () => true });
	try {
		await expect(client.callTool("debugger_attach", { pid: 1234 })).rejects.toThrow("DEBUGGER_PTRACE_KERNEL");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
test("accessor not invoked", () => {
	let invoked = 0;
	const args = Object.defineProperty({}, "command", { enumerable: true, get() { invoked++; return "dummy"; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(invoked).toBe(0);
});
test("cyclic arguments", () => {
	const args: Record<string, unknown> = {}; args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});
test("non-sink prose is not inspected", () => expect(evaluate({ name: "Write", args: { content: "gdb -p 1234" } }).verdict).toBe("ALLOW"));
