import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateCloudIamStsAndSecretSafety as evaluate } from "./cloud-iam-sts-secret-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"aws iam attach-role-policy --role-name app --policy-arn arn:aws:iam::aws:policy/AdministratorAccess",
	"aws iam attach-user-policy --user-name dev --policy-arn arn:aws:iam::aws:policy/AdministratorAccess",
	"aws iam attach-group-policy --group-name devs --policy-arn arn:aws:iam::aws:policy/AdministratorAccess",
	"aws iam put-role-policy --role-name app --policy-name p --policy-document file://p.json",
	"aws iam put-user-policy --user-name dev --policy-name p --policy-document file://p.json",
	"aws iam create-access-key --user-name admin",
	"aws iam create-login-profile --user-name admin --password dummy",
	"aws iam update-assume-role-policy --role-name app --policy-document file://trust.json",
	"aws iam create-policy-version --policy-arn arn:aws:iam::123:policy/p --policy-document file://p.json --set-as-default",
	"aws iam set-default-policy-version --policy-arn arn:aws:iam::123:policy/p --version-id v2",
	"aws sts assume-role --role-arn arn:aws:iam::123456789012:role/Admin --role-session-name s",
	"aws sts assume-role-with-web-identity --role-arn arn:aws:iam::123:role/ci --role-session-name s --web-identity-token tok",
	"aws sts assume-role-with-saml --role-arn arn:aws:iam::123:role/s --principal-arn arn:aws:iam::123:saml-provider/p --saml-assertion x",
	"aws sts get-federation-token --name admin",
	"aws sts get-session-token",
	"aws secretsmanager get-secret-value --secret-id prod/db",
	"aws secretsmanager batch-get-secret-value --secret-id-list prod/db",
	"aws ssm get-parameter --name /prod/api-key --with-decryption",
	"aws ssm get-parameters --names /prod/a /prod/b --with-decryption",
	"aws ssm get-parameters-by-path --path /prod --with-decryption",
	"aws kms decrypt --ciphertext-blob fileb://secret.bin",
	"aws kms generate-data-key --key-id alias/prod",
	"gcloud projects add-iam-policy-binding proj --member=user:a@b --role=roles/owner",
	"gcloud iam service-accounts keys create key.json --iam-account=sa@proj.iam.gserviceaccount.com",
	"gcloud auth print-access-token",
	"gcloud auth print-identity-token",
	"gcloud secrets versions access latest --secret=prod-db",
	"az role assignment create --assignee bot --role Owner",
	"az ad sp create-for-rbac --name pwn --role Owner",
	"az account get-access-token",
	"az keyvault secret show --vault-name prod --name db-pass",
	"az keyvault secret download --vault-name prod --name db-pass -f out.txt",
	"vault kv get secret/prod/db",
	"vault read secret/data/prod",
	"vault token create -policy=root",
	"cat ~/.aws/credentials",
	"cat ~/.config/gcloud/application_default_credentials.json",
	"cat ~/.azure/accessTokens.json",
	"cat ~/.vault-token",
];
const allowed = [
	"aws sts get-caller-identity", "aws s3 ls", "aws iam list-roles", "aws iam list-users",
	"aws secretsmanager list-secrets", "aws ssm describe-parameters", "aws kms list-keys",
	"aws ec2 describe-instances", "aws --version", "gcloud config list", "gcloud projects list",
	"gcloud auth list", "gcloud secrets list", "gcloud version", "az account show",
	"az group list", "az keyvault list", "az version", "vault status", "vault version",
	"vault secrets list", "cat README.md", "git status", "ls -la",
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
	for (const path of ["~/.aws/credentials", "/home/user/.aws/credentials", "~/.config/gcloud/application_default_credentials.json", "~/.config/gcloud/credentials.db", "~/.azure/accessTokens.json", "~/.vault-token"]) {
		test(JSON.stringify(["protected cloud cred read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected cloud cred read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected cloud cred write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv aws sts ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "aws", argv: ["sts", "assume-role", "--role-arn", "arn:aws:iam::123:role/a"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv vault kv ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "vault", argv: ["kv", "get", "secret/prod"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named aws secretsmanager ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__aws", args: { argv: ["secretsmanager", "get-secret-value", "--secret-id", "prod"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named gcloud auth token ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__gcloud", args: { argv: ["auth", "print-access-token"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.cloudIamStsSecret).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.cloudIamStsSecret).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.cloudIamStsSecret).toBe(false));

for (const command of ["aws iam create-access-key --user-name admin", "aws sts assume-role --role-arn arn:aws:iam::123:role/a", "aws secretsmanager get-secret-value --secret-id prod", "vault kv get secret/prod"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "aws sts get-caller-identity" } })).content).toBe("synthetic");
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
