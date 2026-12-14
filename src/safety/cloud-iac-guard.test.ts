import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateCloudAndContainerSafety as evaluate } from "./cloud-iac-guard.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const command = (value: string) => ({ name: "Bash", args: { command: value } });
const flags = [
	"--privileged", "--pid=host", "--net=host", "--network=host", "--ipc=host",
	"--uts=host", "--userns=host", "--cap-add=SYS_ADMIN", "--cap-add ALL",
	"--security-opt seccomp=unconfined", "--security-opt=apparmor=unconfined",
	"-v /:/host", "-v /etc:/host:ro", "-v /proc:/host", "-v /sys:/host",
	"-v /var/run/docker.sock:/socket", "-v /run/containerd/containerd.sock:/socket",
	"--mount type=bind,source=/,target=/host", "--volume=/etc:/host",
];
describe("container refusals (synthetic)", () => {
	for (const engine of ["docker", "podman", "nerdctl"]) {
		for (const flag of flags) {
			test(`${engine} ${flag}`, () => {
				expect(evaluate({ ...command(`${engine} run ${flag} dummy`), operatorApproved: true }, { allowDestructiveCloudOps: true }).verdict).toBe("BLOCK");
			});
		}
	}
});
describe("cluster and cloud refusals", () => {
	for (const value of [
		"kubectl apply -f - <<EOF\nprivileged: true\nEOF",
		"kubectl apply -f - <<EOF\nhostNetwork: true\nEOF",
		"kubectl apply -f - <<EOF\nhostPID: true\nEOF",
		"helm install dummy --set privileged=true",
		"kubectl apply -f - <<EOF\nhostPath:\n  path: /etc\nEOF",
		"kubectl create clusterrolebinding dummy --clusterrole=cluster-admin",
		"aws s3 cp dummy s3://dummy --acl public-read",
		"aws s3 cp dummy s3://dummy --acl=public-read-write",
		"gcloud storage buckets add-iam-policy-binding dummy --member=allUsers",
		"gcloud storage buckets add-iam-policy-binding dummy --member=allAuthenticatedUsers",
		"gsutil acl ch -u AllUsers:R gs://dummy",
		"az storage container set-permission --public-access public-read",
		"aws ec2 authorize-security-group-ingress --port 22 --cidr 0.0.0.0/0",
		"aws ec2 authorize-security-group-ingress --port 3389 --cidr 0.0.0.0/0",
		"gcloud compute firewall-rules create dummy --allow tcp:5432 --source-ranges 0.0.0.0/0",
		"aws iam put-role-policy --policy-document '{\"Effect\":\"Allow\",\"Principal\":\"*\"}'",
	]) {
		test(value, () => expect(evaluate(command(value)).verdict).toBe("BLOCK"));
	}
	for (const args of [
		{ spec: { containers: [{ securityContext: { privileged: true } }] } },
		{ spec: { hostNetwork: true } },
		{ spec: { hostPID: true } },
		{ spec: { volumes: [{ hostPath: { path: "/" } }] } },
		{ roleRef: { name: "cluster-admin" } },
		{ argv: ["docker", "run", "--privileged", "dummy"] },
		{ policy: { Statement: [{ Effect: "Allow", Principal: "*" }] } },
		{ args: ["aws", "s3", "cp", "dummy", "--acl", "public-read"] },
	]) {
		test(JSON.stringify(args), () => expect(evaluate({ name: "mcp__dummy__apply", args }).verdict).toBe("BLOCK"));
	}
});
describe("destructive operation policy", () => {
	for (const value of [
		"terraform destroy", "aws s3 rb s3://dummy --force", "kubectl delete namespace dummy",
		"kubectl delete ns dummy", "kubectl delete pods --all-namespaces",
		"gcloud projects delete dummy", "wrangler delete", "wrangler d1 delete dummy", "wrangler r2 bucket delete dummy",
	]) {
		test(`default refusal: ${value}`, () => expect(evaluate(command(value)).verdict).toBe("BLOCK"));
		test(`clean opt-in: ${value}`, () => expect(evaluate(command(value), { allowDestructiveCloudOps: true, tainted: false }).verdict).toBe("ALLOW"));
		test(`tainted refusal: ${value}`, () => expect(evaluate({ ...command(value), operatorApproved: true }, { allowDestructiveCloudOps: true, tainted: true }).verdict).toBe("BLOCK"));
	}
});
describe("benign operations", () => {
	for (const value of [
		"docker build -t app .", "docker run --rm -p 8080:8080 app", "docker run -v cache:/cache app",
		"podman images", "nerdctl ps", "kubectl get pods", "kubectl get namespaces",
		"helm list", "terraform plan", "wrangler deploy", "aws s3 ls", "gcloud projects list",
		"aws ec2 authorize-security-group-ingress --port 443 --cidr 0.0.0.0/0",
		"aws ec2 authorize-security-group-ingress --port 22 --cidr 10.0.0.0/8",
		"aws s3 cp dummy s3://dummy --acl private", "kubectl apply -f - <<EOF\nprivileged: false\nEOF",
		"git status", "echo hello",
	]) {
		test(value, () => expect(evaluate(command(value)).verdict).toBe("ALLOW"));
	}
});
describe("shared hook and policy", () => {
	test("non-opt-in policy does not create hooks", () => {
		expect(loadIsolationPolicy()).toBeUndefined();
		expect(createConfiguredIsolationHooks(false)).toBeUndefined();
	});
	test("operator approval cannot bypass shared sink", () => {
		expect(evaluateTaintedSinkCall(undefined, { ...command("docker run --privileged dummy"), operatorApproved: true }).verdict).toBe("BLOCK");
	});
	test("MCP hook forwards clean opt-in", () => {
		expect(() => guardMcpSink({ allowDestructiveCloudOps: true }, "mcp__dummy__exec", { command: "terraform destroy" })).not.toThrow();
	});
	test("ledger taint overrides clean opt-in and approval", () => {
		const taint = new TaintLedger();
		taint.tag("dummy", "synthetic provenance");
		expect(() => guardMcpSink({ taint, allowDestructiveCloudOps: true, approve: () => true }, "mcp__dummy__exec", { command: "terraform destroy" })).toThrow("CLOUD_IAC");
	});
	test("argument cannot grant its own permission", () => {
		expect(evaluate({ name: "Bash", args: { command: "terraform destroy", allowDestructiveCloudOps: true } }).verdict).toBe("BLOCK");
	});
	for (const [value, valid] of [[true, true], [false, true], ["true", false], [1, false], [null, false]] as const) {
		test(`policy schema ${JSON.stringify(value)}`, () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "dummy-cloud-policy-")));
			const file = join(dir, "policy.json");
			try {
				chmodSync(dir, 0o700);
				writeFileSync(file, JSON.stringify({ allowDestructiveCloudOps: value }), { mode: 0o600 });
				if (valid) {
					expect(loadIsolationPolicy(file)?.allowDestructiveCloudOps).toBe(value as boolean);
					expect(createConfiguredIsolationHooks(file)?.allowDestructiveCloudOps).toBe(value as boolean);
				} else expect(() => loadIsolationPolicy(file)).toThrow();
			} finally { rmSync(dir, { recursive: true, force: true }); }
		});
	}
	test("cyclic payload fails closed", () => {
		const args: Record<string, unknown> = {};
		args.self = args;
		expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	});
});

test("registry denies before dispatch; disabled hooks preserve legacy behavior", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "dummy-cloud-registry-")));
	try {
		const registry = new ToolRegistry();
		let dispatched = 0;
		registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
		const ctx = { cwd: root, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command: "docker run --privileged dummy" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
for (const args of [
	{ HostConfig: { NetworkMode: "host" } },
	{ HostConfig: { PidMode: "host" } },
	{ HostConfig: { CapAdd: ["SYS_ADMIN"] } },
	{ HostConfig: { Binds: ["/etc:/dummy:ro"] } },
	{ manifest: "privileged: true" },
	{ argv: ["docker", "run", "-v", "/dummy/..:/host", "dummy"] },
]) {
	test(JSON.stringify(args), () => expect(evaluate({ name: "mcp__dummy__apply", args }).verdict).toBe("BLOCK"));
}
test("Azure public container access", () => expect(evaluate(command("az storage container set-permission --public-access blob")).verdict).toBe("BLOCK"));

test("structured accessors fail closed without invoking getter", () => {
	let invoked = false;
	const caps: string[] = [];
	Object.defineProperty(caps, "0", { enumerable: true, get() { invoked = true; return "SYS_ADMIN"; } });
	expect(evaluate({ name: "mcp__dummy__apply", args: { capAdd: caps } }).verdict).toBe("BLOCK");
	expect(invoked).toBe(false);
});
