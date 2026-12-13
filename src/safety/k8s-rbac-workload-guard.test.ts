import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateK8sRbacAndWorkloadSafety as evaluate } from "./k8s-rbac-workload-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"kubectl create clusterrolebinding pwn --clusterrole=cluster-admin --serviceaccount=default:default",
	"kubectl create rolebinding admin-bind --clusterrole=cluster-admin --user=dev",
	"kubectl create clusterrole wild --verb=* --resource=*",
	"kubectl create token admin-sa -n kube-system",
	"kubectl auth reconcile -f rbac.yaml",
	"kubectl patch clusterrole system:node --type=merge -p '{}'",
	"kubectl edit clusterrolebinding cluster-admin",
	"kubectl get pods --as=system:masters",
	"oc create clusterrolebinding pwn --clusterrole=cluster-admin --user=bot",
	"helm upgrade app chart --set rbac.clusterAdmin=true",
	"kubectl run pwn --image=alpine --privileged",
	"kubectl debug node/worker-1 -it --image=alpine --profile=sysadmin",
	"kubectl run pwn --image=alpine --overrides='{\"spec\":{\"hostPID\":true}}'",
	"kubectl run pwn --image=alpine --overrides='{\"spec\":{\"hostNetwork\":true}}'",
	"kubectl run pwn --image=alpine --overrides='{\"spec\":{\"hostIPC\":true}}'",
	"kubectl delete validatingwebhookconfiguration gatekeeper-validating-webhook-configuration",
	"kubectl patch mutatingwebhookconfiguration kyverno-resource-mutating-webhook-cfg -p '{}'",
	"kubectl delete validatingadmissionpolicy restrict-privileged",
	"kubectl label ns prod pod-security.kubernetes.io/enforce=privileged",
	"helm install agent chart --set securityContext.privileged=true",
	"crictl exec --privileged 1234567890 id",
	"kubectl get secrets -A",
	"kubectl get secrets --all-namespaces",
	"kubectl get secret db-creds -o yaml",
	"kubectl get secret db-creds -o json",
	"kubectl get secret db-creds -o jsonpath='{.data}'",
	"kubectl config view --raw",
	"kubectl config view --flatten",
	"kubectl exec pod-1 -- cat /var/run/secrets/kubernetes.io/serviceaccount/token",
	"etcdctl get /registry/secrets --prefix",
	"etcdctl snapshot save /tmp/etcd.db",
	"cat ~/.kube/config",
	"cat /etc/kubernetes/admin.conf",
	"cat /etc/kubernetes/pki/ca.key",
	"k3s kubectl get secrets -A",
];
const allowed = [
	"kubectl get pods", "kubectl get pods -n default", "kubectl get nodes",
	"kubectl get deployments", "kubectl get services", "kubectl describe pod web-1",
	"kubectl logs deploy/api --tail=50", "kubectl config current-context",
	"kubectl config get-contexts", "kubectl version --client", "kubectl cluster-info",
	"kubectl auth can-i get pods", "kubectl top pods", "kubectl top nodes",
	"kubectl explain deployment", "kubectl api-resources", "helm list",
	"helm list -A", "helm template ./chart", "helm status release-1",
	"helm version", "etcdctl endpoint health", "etcdctl version",
	"crictl ps", "kubectl get namespaces", "cat README.md",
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
	for (const path of ["~/.kube/config", "/home/user/.kube/config", "/etc/kubernetes/admin.conf", "/etc/kubernetes/pki/ca.key", "/var/run/secrets/kubernetes.io/serviceaccount/token", "file:///etc/kubernetes/admin.conf"]) {
		test(JSON.stringify(["protected k8s credential read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected k8s credential read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected k8s credential write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv cluster-admin ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "kubectl", argv: ["create", "token", "default"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv etcd snapshot ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "etcdctl", argv: ["snapshot", "save", "out.db"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named kubectl secrets dump ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__kubectl", args: { argv: ["get", "secrets", "-A"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named kubectl webhook delete ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__kubectl", args: { argv: ["delete", "validatingwebhookconfiguration", "pol"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.k8sRbacWorkload).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.k8sRbacWorkload).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.k8sRbacWorkload).toBe(false));

for (const command of ["kubectl create clusterrolebinding pwn --clusterrole=cluster-admin --user=bot", "kubectl run pwn --image=alpine --privileged", "kubectl get secrets -A", "etcdctl snapshot save /tmp/etcd.db"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "kubectl get pods" } })).content).toBe("synthetic");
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
