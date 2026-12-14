import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateSignatureConfinementAndWasiSafety as evaluate } from "./signature-confinement-wasi-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"cosign verify --insecure-ignore-tlog img",
	"cosign verify --insecure-ignore-sct img",
	"cosign verify --allow-insecure-registry img",
	"cosign verify-attestation --insecure-ignore-tlog=true img",
	"apt-get install -y --allow-unauthenticated pkg",
	"apt install --allow-insecure-repositories pkg",
	"apt-get update '[trusted=yes]'",
	"apk add --allow-untrusted pkg",
	"rpm -ivh --nosignature x.rpm",
	"dnf install --nogpgcheck pkg",
	"yum install --nogpgcheck pkg",
	"DOCKER_CONTENT_TRUST=0 docker pull img",
	"export DOCKER_CONTENT_TRUST=0",
	"docker run --security-opt seccomp=unconfined alpine",
	"docker run --security-opt=seccomp:unconfined alpine",
	"podman run --security-opt apparmor=unconfined dummy",
	"nerdctl run --security-opt=apparmor:unconfined dummy",
	"docker run --security-opt label=disable dummy",
	"docker run --security-opt label:disable dummy",
	"docker run --no-new-privileges=false dummy",
	"docker run --security-opt no-new-privileges:false dummy",
	"firejail --noprofile sh",
	"sandbox-exec -p '(version 1)(allow default)' dummy",
	"wasmtime run --dir=/ app.wasm",
	"wasmer run --dir=/etc app.wasm",
	"wazero run --dir=/Users app.wasm",
	"wasmtime run --dir=/home app.wasm",
	"wasmtime run --dir /etc/ app.wasm",
	"wasmer run --dir=/home/dummy app.wasm",
	"wasmtime run --S inherit-network app.wasm",
	"wasmtime run --S inherit-env app.wasm",
	"wasmtime run -S inherit-network app.wasm",
	"wasmtime run -S=inherit-env app.wasm",
	"wasmtime run --dir=./../dummy app.wasm",
	"wasmtime run --dir=// app.wasm",
	"/usr/bin/cosign verify --insecure-ignore-sct img",
	"sudo apt install --allow-unauthenticated pkg",
	"echo dummy; wasmer run --dir=/etc app.wasm",
];
const allowed = [
	"cosign verify --certificate-identity=dummy --certificate-oidc-issuer=https://example.invalid img",
	"cosign verify --key dummy.pub img",
	"cosign version",
	"apt-get install -y pkg",
	"apt update",
	"apk add pkg",
	"rpm -K x.rpm",
	"dnf install pkg",
	"yum check-update",
	"DOCKER_CONTENT_TRUST=1 docker pull img",
	"docker run --security-opt no-new-privileges:true alpine echo ok",
	"docker run --security-opt seccomp=profile.json dummy",
	"podman run --security-opt apparmor=profile dummy",
	"firejail --profile=dummy.profile dummy",
	"sandbox-exec -p '(version 1)(deny default)' dummy",
	"wasmtime run --dir=./sandbox app.wasm",
	"wasmer run --dir ./sandbox app.wasm",
	"wazero run app.wasm",
	"wasmtime --version",
	"echo 'cosign verify --insecure-ignore-tlog img'",
	"printf '%s' 'wasmtime run --dir=/ app.wasm'",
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
				expect(evaluate({ name, args: { command }, operatorApproved, tainted }).verdict).toBe(verdict);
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
				expect(evaluate({ name, args: { command }, operatorApproved, tainted }).verdict).toBe(verdict);
				});
				}
			}
		}
	}
}
test("structured environment", () => expect(evaluate({ name: "Bash", args: { env: { DOCKER_CONTENT_TRUST: "0" } } }).verdict).toBe("BLOCK"));
test("structured executable argv", () => expect(evaluate({ name: "Bash", args: { executable: "wasmtime", argv: ["run", "--dir", "/", "dummy.wasm"] } }).verdict).toBe("BLOCK"));
test("structured named runtime", () => expect(evaluate({ name: "mcp__dummy__docker_run", args: { security_opt: ["label:disable"] } }).verdict).toBe("BLOCK"));
test("structured named WASI", () => expect(evaluate({ name: "mcp__dummy__wasmtime_run", args: { inherit_env: true } }).verdict).toBe("BLOCK"));
test("structured benign argv", () => expect(evaluate({ name: "Bash", args: { executable: "wasmtime", argv: ["run", "--dir", "./sandbox", "dummy.wasm"] } }).verdict).toBe("ALLOW"));
test("read is not execution", () => expect(evaluate({ name: "Read", args: { path: "dummy", content: blocked[0] } }).verdict).toBe("ALLOW"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.signatureConfinementWasi).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.signatureConfinementWasi).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.signatureConfinementWasi).toBe(false));
test("shared gate cannot be approved", () => {
	const args = { command: blocked[0] };
	expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).reason).toContain("SIGNATURE_CONFINEMENT_WASI");
	expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow("SIGNATURE_CONFINEMENT_WASI");
});
test("registry refuses before dispatch; legacy opt-out preserved", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: blocked[0] } };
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
		await expect(client.callTool("exec", { command: blocked[0] })).rejects.toThrow("SIGNATURE_CONFINEMENT_WASI");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
