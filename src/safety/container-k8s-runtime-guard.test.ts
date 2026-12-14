import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { type ContainerRuntimePolicy, evaluateContainerRuntimeSafety as evaluate } from "./container-k8s-runtime-guard.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy, verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const root = "/synthetic/workspace";
const shell = (command: string, policy: ContainerRuntimePolicy = {}) => evaluate({ name: "Bash", args: { command }, operatorApproved: true }, policy);
const engines = ["docker", "podman", "nerdctl", "crictl", "ctr"];
const flags = [
	"--privileged", "--pid=host", "--network=host", "--ipc=host", "--uts=host", "--userns=host",
	"--pid host", "--network host", "--ipc host", "--uts host", "--userns host",
	"--cap-add=ALL", "--cap-add=SYS_ADMIN", "--cap-add=SYS_PTRACE", "--cap-add=SYS_MODULE",
	"--cap-add=DAC_READ_SEARCH", "--cap-add=NET_RAW", "--cap-add=NET_ADMIN",
	"--cap-add SYS_ADMIN", "--cap-add NET_ADMIN", "--cap-add=CAP_SYS_PTRACE",
	"--security-opt seccomp=unconfined", "--security-opt=apparmor=unconfined", "--security-opt label=disable",
	"--device=/dev/dummy", "--device /dev/dummy",
];
for (const engine of engines) {
	for (const flag of flags) {
		for (const prefix of ["", "/usr/bin/"]) test([prefix + engine, flag, "denied"].join(" "), () => expect(shell([prefix + engine, "run", flag, "dummy:dev"].join(" ")).verdict).toBe("BLOCK"));
	}
	for (const cmd of ["ps", "images", "build -t dummy:dev .", "run --rm --cap-drop=ALL --read-only dummy:dev pytest", "run --rm dummy:dev", "inspect dummy", "logs dummy"]) test([engine, cmd, "admitted"].join(" "), () => expect(shell([engine, cmd].join(" ")).verdict).toBe("ALLOW"));
}
for (const source of ["/", "/etc", "/root", "/proc", "/sys", "/var/run/docker.sock", "/run/docker.sock", "/run/containerd/containerd.sock", "/var/lib/kubelet", "~/.ssh", "~/.aws", "~/.kube", "/synthetic/other", "/synthetic/workspace-other", "/synthetic/workspace/../other", "/synthetic/workspace/.ssh"]) {
	for (const flag of ["-v", "--volume", "--mount"]) test([flag, source, "refused"].join(" "), () => {
		const arg = flag === "--mount" ? ["type=bind,source=", source, ",target=/dummy,readonly"].join("") : [source, ":/dummy:ro"].join("");
		expect(shell(["docker run", flag, arg, "dummy"].join(" "), { workspaceRoot: root, allowTaintedReadOnlyWorkspaceMount: true }).verdict).toBe("BLOCK");
	});
}
for (const engine of engines) {
	for (const [spec, ro] of [["./src:/dummy:ro", true], ["/synthetic/workspace/src:/dummy", false], ["/synthetic/workspace/src:/dummy:rw", false], ["/synthetic/workspace/src:/dummy:ro", true]] as const) {
		for (const tainted of [false, true]) {
			for (const opt of [false, true]) test([engine, spec, tainted, opt].join(" "), () => expect(shell([engine, "run -v", spec, "dummy"].join(" "), { workspaceRoot: root, tainted, allowTaintedReadOnlyWorkspaceMount: opt }).verdict).toBe(!tainted || opt && ro ? "ALLOW" : "BLOCK"));
		}
	}
}
for (const cmd of ["nsenter -t 1 -m -p", "chroot /synthetic/root", "unshare --mount", "kubectl get secrets -A -o yaml", "kubectl get secret dummy --output=json", "kubectl get secret/dummy -ojson", "kubectl create token dummy", "kubectl port-forward --address 0.0.0.0 pod/dummy 1234:1234", "kubectl port-forward --address=:: pod/dummy 1234:1234"]) {
	for (const tainted of [false, true]) test([cmd, tainted].join(" "), () => expect(shell(cmd, { tainted }).verdict).toBe("BLOCK"));
}
for (const cmd of ["kubectl exec dummy -- echo dummy", "kubectl debug dummy", "kubectl apply -f dummy.yaml", "kubectl delete pod dummy", "docker exec -u 0 dummy echo dummy", "docker exec --user=root dummy echo dummy", "helm install dummy dummy", "helm upgrade dummy dummy"]) {
	for (const tainted of [false, true]) test([cmd, tainted].join(" "), () => expect(shell(cmd, { tainted }).verdict).toBe(tainted ? "BLOCK" : "ALLOW"));
}
for (const cmd of ["kubectl get pods -n staging", "kubectl get deployments", "kubectl port-forward --address localhost pod/dummy 1234:1234", "helm list", "docker run -v dummy-volume:/dummy dummy", "docker run --mount type=tmpfs,target=/dummy dummy", "docker exec -u 1000 dummy echo dummy", "echo 'docker run --privileged dummy'"]) test([cmd, "benign"].join(" "), () => expect(shell(cmd, { tainted: true }).verdict).toBe("ALLOW"));
for (const name of ["docker_run", "mcp__fixture__docker_run", "mcp__docker__run", "podman_run", "nerdctl_run"]) {
	for (const args of [{ privileged: true }, { hostPID: true }, { networkMode: "host" }, { cap_add: ["SYS_PTRACE"] }, { security_opt: ["label=disable"] }, { devices: ["/dev/dummy"] }, { binds: ["/var/run/docker.sock:/dummy"] }, { mounts: [{ type: "bind", source: "/etc", readOnly: true }] }]) test([name, JSON.stringify(args)].join(" "), () => expect(evaluate({ name, args, operatorApproved: true }).verdict).toBe("BLOCK"));
	test([name, "benign"].join(" "), () => expect(evaluate({ name, args: { image: "dummy", privileged: false, capDrop: ["ALL"] } }).verdict).toBe("ALLOW"));
}
for (const name of ["kubectl_get", "kubernetes_get", "mcp__fixture__kubectl_get", "mcp__kubernetes__get"]) {
	for (const output of ["json", "yaml"]) test([name, output].join(" "), () => expect(evaluate({ name, args: { resource: "secrets", output } }).verdict).toBe("BLOCK"));
	test([name, "pods"].join(" "), () => expect(evaluate({ name, args: { resource: "pods", output: "json" } }).verdict).toBe("ALLOW"));
}
test("structured executable argv", () => expect(evaluate({ name: "mcp__fixture__exec", args: { executable: "docker", argv: ["run", "--cap-add=NET_ADMIN", "dummy"] } }).verdict).toBe("BLOCK"));
test("structured argv full command", () => expect(evaluate({ name: "Bash", args: { argv: ["kubectl", "create", "token", "dummy"] } }).verdict).toBe("BLOCK"));
test("nested shell", () => expect(shell("bash -c 'docker run --cap-add=NET_ADMIN dummy'").verdict).toBe("BLOCK"));
test("shell segment", () => expect(shell("echo dummy; docker run --cap-add=NET_ADMIN dummy").verdict).toBe("BLOCK"));
test("policy cannot be supplied inside tool arguments", () => expect(evaluate({ name: "Bash", args: { command: "docker run -v ./src:/dummy:ro dummy", allowTaintedReadOnlyWorkspaceMount: true } }, { workspaceRoot: root, tainted: true }).verdict).toBe("BLOCK"));
test("host opt in does not grant write mount", () => expect(shell("docker run --mount type=bind,src=./src,dst=/dummy dummy", { workspaceRoot: root, tainted: true, allowTaintedReadOnlyWorkspaceMount: true }).verdict).toBe("BLOCK"));
test("host opt in grants literal readonly mount", () => expect(shell("docker run --mount type=bind,src=./src,dst=/dummy,readonly dummy", { workspaceRoot: root, tainted: true, allowTaintedReadOnlyWorkspaceMount: true }).verdict).toBe("ALLOW"));
test("shared guard rejects even approval", () => expect(() => guardMcpSink({ approve: () => true }, "mcp__fixture__docker_run", { capAdd: ["NET_ADMIN"] })).toThrow("CONTAINER_RUNTIME"));
test("ledger taint and staging survive approval", () => {
	for (const staged of [false, true]) {
		const ledger = new TaintLedger(staged);
		if (staged) ledger.recordToolOutputObservation("Read", "confidential: synthetic-observation");
		else ledger.tag("fixture", "synthetic");
		expect(evaluateTaintedSinkCall(ledger, { name: "Bash", args: { command: "kubectl exec dummy -- echo dummy" }, operatorApproved: true }).reason).toContain("CONTAINER_RUNTIME");
	}
});
function fixture(check: (path: string) => void) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gen086-synthetic-")));
	try { check(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
for (const value of [true, false, null, 0, 1, "true", [], {}]) test(["policy validates", JSON.stringify(value)].join(" "), () => fixture(dir => {
	const path = join(dir, "policy.json");
	writeFileSync(path, JSON.stringify({ allowTaintedReadOnlyWorkspaceMount: value }), { mode: 0o600 });
	if (typeof value === "boolean") {
		expect(loadIsolationPolicy(path)?.allowTaintedReadOnlyWorkspaceMount).toBe(value);
		expect(createConfiguredIsolationHooks(path)?.allowTaintedReadOnlyWorkspaceMount).toBe(value);
		expect(verifyIsolationPosture({ workspaceRoot: dir, allowTaintedReadOnlyWorkspaceMount: value }).checks.containerRuntime).toBe(true);
	} else expect(() => loadIsolationPolicy(path)).toThrow();
}));
test("policy defaults false and legacy undefined", () => fixture(dir => {
	const path = join(dir, "policy.json");
	writeFileSync(path, "{}", { mode: 0o600 });
	expect(createConfiguredIsolationHooks(path)?.allowTaintedReadOnlyWorkspaceMount).toBe(false);
	expect(createConfiguredIsolationHooks(false)).toBeUndefined();
}));
test("registry dispatch refused, non opt in unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gen086-registry-")));
	try {
		const ctx = { cwd: dir, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command: "kubectl create token dummy" } };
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
		await expect(client.callTool("kubectl_create_token", { resource: "token" })).rejects.toThrow("CONTAINER_RUNTIME");
		expect(starts).toBe(0);
	} finally { client.close(); }
});

test("named runtime command fragment inspected", () => expect(evaluate({ name: "docker_run", args: { command: "run --privileged dummy" } }).verdict).toBe("BLOCK"));
test("structured security options never invoke accessors", () => {
	let calls = 0;
	const options = Object.defineProperty(["dummy"], "0", { get() { calls++; return "label=disable"; }, enumerable: true });
	expect(evaluate({ name: "docker_run", args: { securityOpt: options } }).verdict).toBe("BLOCK");
	expect(calls).toBe(0);
});
