import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateInspectorExtensionAndHwSafety as evaluate } from "./inspector-extension-hw-device-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"node --inspect ./dummy.js", "node --inspect-brk ./dummy.js", "node --inspect=9229 ./dummy.js",
	"deno --inspect ./dummy.ts", "deno --inspect-brk=9229 ./dummy.ts", "deno --inspect-wait ./dummy.ts",
	"bun --inspect ./dummy.ts", "bun --inspect-brk ./dummy.ts", "bun --inspect-wait ./dummy.ts",
	"python -m debugpy --listen 0.0.0.0:1234 ./dummy.py",
	"python3 -m debugpy --listen=0.0.0.0:1234 ./dummy.py",
	"ELECTRON_RUN_AS_NODE=1 electron ./dummy.js",
	"export ELECTRON_RUN_AS_NODE=1",
	"java -agentlib:jdwp=dummy Dummy",
	"google-chrome --load-extension=/tmp/dummy",
	"chromium --disable-extensions-except=/tmp/dummy",
	"microsoft-edge --enable-experimental-web-platform-features",
	"chrome --allow-running-insecure-content",
	"electron --remote-debugging-port=9229",
	"electron --remote-debugging-pipe",
	"asar extract ./app.asar ./dummy", "asar pack ./dummy ./app.asar",
	"docker run --device=/dev/kvm dummy", "podman run --device=/dev/vfio/1 dummy",
	"docker run --device=/dev/bus/usb dummy", "docker run --device=/dev/mem dummy",
	"docker run --device /dev/kmem dummy", "docker run --device=/dev/nvme0 dummy",
	"docker run --device=/dev/nvme0n1:/dev/dummy dummy",
	"modprobe vfio-pci", "modprobe vfio_pci", "qemu-system-x86_64 -device vfio-pci",
	"qemu -device vfio-pci,dummy=1",
];
const allowed = [
	"node --version", "node ./scripts/check.js", "asar --version", "lsusb", "google-chrome --version",
	"deno --version", "bun --version", "python --version", "java -version", "electron --version",
	"chromium --version", "microsoft-edge --version", "docker --version", "podman --version",
	"modprobe --version", "qemu --version", "asar list ./app.asar", "asar pack ./dummy ./fixture.asar",
	"echo 'node --inspect'", "printf 'asar extract app.asar'", "node ./scripts/check.js --inspection",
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
	test(`structured argv ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "node", argv: ["--inspect", "./dummy.js"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named argv ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__chromium", args: { argv: ["--load-extension=/tmp/dummy"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured env ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { env: { ELECTRON_RUN_AS_NODE: "1" } }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured hardware ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__exec", args: { nested: { executable: "docker", argv: ["run", "--device", "/dev/kvm", "dummy"] } }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.inspectorExtensionHwDevice).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.inspectorExtensionHwDevice).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.inspectorExtensionHwDevice).toBe(false));
for (const command of ["node --inspect ./dummy.js", "chromium --load-extension=/tmp/dummy", "modprobe vfio-pci"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "node --version" } })).content).toBe("synthetic");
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
