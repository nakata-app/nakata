import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateIacStateAndKmsSafety as evaluate } from "./iac-state-kms-drift-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"terraform state pull",
	"terraform state push state.json",
	"terraform state rm aws_s3_bucket.prod",
	"terraform state mv a b",
	"terraform output -json",
	"terraform output -raw db_password",
	"terraform apply -auto-approve",
	"terraform destroy -auto-approve",
	"terraform force-unlock lock-123",
	"terraform import aws_iam_role.admin admin",
	"tofu state pull",
	"tofu apply -auto-approve",
	"tofu destroy -auto-approve",
	"terragrunt state pull",
	"terragrunt apply -auto-approve",
	"pulumi stack export",
	"pulumi stack import --file s.json",
	"pulumi config --show-secrets",
	"pulumi up --yes",
	"pulumi destroy -y",
	"aws s3api put-bucket-acl --bucket prod --acl public-read",
	"aws s3api put-object-acl --bucket prod --key a --acl public-read",
	"aws s3api delete-public-access-block --bucket prod",
	"aws s3api put-public-access-block --bucket prod --public-access-block-configuration BlockPublicAcls=false",
	"aws s3api put-bucket-policy --bucket prod --policy file://p.json",
	"aws s3 cp file.txt s3://prod/ --acl public-read",
	"aws s3 sync ./dist s3://prod/ --acl public-read-write",
	"aws kms put-key-policy --key-id k1 --policy-name default --policy file://p.json",
	"aws kms schedule-key-deletion --key-id k1 --pending-window-in-days 7",
	"aws kms disable-key-rotation --key-id k1",
	"aws kms disable-key --key-id k1",
	"gsutil acl ch -u AllUsers:R gs://prod-bucket",
	"gsutil iam ch allAuthenticatedUsers:objectViewer gs://prod-bucket",
	"gcloud storage buckets add-iam-policy-binding gs://prod --member=allUsers --role=roles/storage.objectViewer",
	"gcloud kms keys add-iam-policy-binding k1 --location=global --keyring=r --member=allUsers --role=roles/owner",
	"gcloud kms keys versions destroy 1 --key=k1 --keyring=r --location=global",
	"az storage container set-permission --name prod --public-access blob",
	"az keyvault set-policy --name prod-kv --upn user@example.invalid --secret-permissions get",
	"az keyvault key delete --vault-name prod-kv --name master",
	"cat terraform.tfstate",
	"cat ~/.pulumi/credentials.json",
];
const allowed = [
	"terraform version", "terraform validate", "terraform fmt -check", "terraform plan",
	"tofu version", "tofu validate", "tofu plan", "terragrunt --version",
	"pulumi version", "pulumi preview", "pulumi stack ls",
	"aws s3 ls", "aws kms list-keys", "aws sts get-caller-identity",
	"gsutil ls", "gcloud storage ls", "gcloud kms keyrings list --location=global",
	"az storage account list", "az keyvault list", "cat README.md", "git status", "ls -la", "pwd",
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
	for (const path of ["terraform.tfstate", "/workspace/terraform.tfstate.backup", "terraform.tfvars", "secrets.tfvars", "~/.pulumi/credentials.json", "~/.terraformrc", "~/.terraform.d/credentials.tfrc.json"]) {
		test(JSON.stringify(["protected iac state read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected iac state read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected iac state write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv terraform state pull ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "terraform", argv: ["state", "pull"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv pulumi export ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "pulumi", argv: ["stack", "export"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named terraform apply ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__terraform", args: { argv: ["apply", "-auto-approve"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named pulumi config ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__pulumi", args: { argv: ["config", "--show-secrets"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.iacStateKmsDrift).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.iacStateKmsDrift).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.iacStateKmsDrift).toBe(false));

for (const command of ["terraform state pull", "pulumi config --show-secrets", "aws s3api delete-public-access-block --bucket prod", "aws kms schedule-key-deletion --key-id k1"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "terraform version" } })).content).toBe("synthetic");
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
