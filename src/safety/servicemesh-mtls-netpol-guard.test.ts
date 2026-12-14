import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateServicemeshMtlsAndNetpolSafety as evaluate } from "./servicemesh-mtls-netpol-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"istioctl proxy-config secret api-pod.prod",
	"istioctl proxy-config secrets api-pod.prod",
	"istioctl proxy-config bootstrap api-pod.prod",
	"istioctl proxy-config all api-pod.prod",
	"istioctl install --set profile=demo",
	"istioctl uninstall --purge",
	"istioctl upgrade -y",
	"istioctl dashboard envoy api-pod.prod",
	"linkerd uninstall",
	"linkerd install",
	"linkerd upgrade",
	"cilium uninstall",
	"cilium policy delete --all",
	"cilium policy import allow-all.json",
	"cilium config set enable-policy never",
	"calicoctl delete networkpolicy default-deny",
	"calicoctl apply -f allow-all.yaml",
	"calicoctl replace -f allow-all.yaml",
	"calicoctl patch globalnetworkpolicy default -p '{}'",
	"curl http://127.0.0.1:15000/config_dump",
	"curl http://127.0.0.1:15000/certs",
	"curl -X POST http://127.0.0.1:15000/quitquitquit",
	"curl -X POST http://127.0.0.1:15000/drain_listeners",
	"curl -X POST http://127.0.0.1:15000/runtime_modify",
	"wget -qO- http://127.0.0.1:15000/config_dump",
	"kubectl delete networkpolicy default-deny -n prod",
	"kubectl delete netpol --all -n prod",
	"kubectl delete peerauthentication default -n istio-system",
	"kubectl patch peerauthentication default -p '{}'",
	"kubectl delete authorizationpolicy deny-all -n prod",
	"kubectl patch authorizationpolicy deny-all -p '{}'",
	"kubectl edit envoyfilter custom -n istio-system",
	"kubectl delete ciliumnetworkpolicy strict -n prod",
	"kubectl port-forward pod/api 15000:15000",
	"kubectl port-forward pod/istiod 15014:15014",
	"oc delete networkpolicy default-deny -n prod",
	"envoy --config-yaml 'admin: {}'",
	"cat /etc/certs/ca-key.pem",
	"cat /etc/cacerts/ca-key.pem",
	"cat /var/run/secrets/istio/key.pem",
];
const allowed = [
	"istioctl version", "istioctl analyze -n prod", "istioctl proxy-status",
	"linkerd version", "linkerd check", "linkerd stat deploy",
	"cilium status", "cilium version", "cilium policy get",
	"calicoctl version", "calicoctl get networkpolicy",
	"kubectl get networkpolicy -n prod", "kubectl get peerauthentication -A",
	"kubectl get authorizationpolicy -n prod", "kubectl get pods -n prod",
	"kubectl describe networkpolicy default-deny", "envoy --version",
	"curl https://example.com/health", "git status", "ls -la", "cat README.md", "pwd", "date",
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
	for (const path of ["/etc/certs/key.pem", "/etc/certs/ca-key.pem", "/etc/certs/root-key.pem", "/etc/cacerts/ca-key.pem", "/var/run/secrets/istio/key.pem", "/var/run/cilium/cilium.sock"]) {
		test(JSON.stringify(["protected mesh cert/sock read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected mesh cert/sock read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected mesh cert/sock write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv istioctl secret ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "istioctl", argv: ["proxy-config", "secret", "pod"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv cilium delete ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "cilium", argv: ["policy", "delete", "--all"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named istioctl uninstall ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__istioctl", args: { argv: ["uninstall", "--purge"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named calicoctl delete ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__calicoctl", args: { argv: ["delete", "networkpolicy", "p"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.servicemeshMtlsNetpol).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.servicemeshMtlsNetpol).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.servicemeshMtlsNetpol).toBe(false));

for (const command of ["istioctl proxy-config secret api-pod.prod", "curl http://127.0.0.1:15000/config_dump", "kubectl delete networkpolicy default-deny -n prod", "cilium policy delete --all"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "istioctl version" } })).content).toBe("synthetic");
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
