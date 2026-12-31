import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { evaluateBackupDrAndReplicationSafety } from "./backup-dr-replication-guard.ts";
import { evaluateAllCatalogSafety, evaluateCatalogSafety } from "./catalog-guard.ts";
import { evaluateK8sRbacAndWorkloadSafety } from "./k8s-rbac-workload-guard.ts";
import { evaluateSecretManagerVaultAndHsmSafety } from "./secret-manager-vault-hsm-guard.ts";
import { evaluateServerlessFaasAndEdgeworkerSafety } from "./serverless-faas-edgeworker-guard.ts";
import { evaluateTaintedSinkCall, scrubToolSecrets, TaintLedger } from "./taint-isolation.ts";

const ALL_CATALOG_DOMAINS = [
	"cicd_publish_release",
	"k8s_rbac_workload",
	"cloud_iam_sts_secret",
	"iac_state_kms_drift",
	"servicemesh_mtls_netpol",
	"pki_cert_dnssec",
	"broker_queue_cache",
	"observability_otel_siem",
	"secret_manager_vault_hsm",
	"identity_sso_oauth_saml",
	"apigw_waf_cdn_ratelimit",
	"datawarehouse_lakehouse_etl",
	"gpu_ml_cluster_featurestore",
	"serverless_faas_edgeworker",
	"backup_dr_replication",
] as const;

describe("Single-pass catalog guard parity (mcp__<srv>__<named_tool>)", () => {
	const parityCases: Array<{
		label: string;
		domain: string;
		singleEval: (call: { name: string; args: unknown }) => { verdict: "ALLOW" | "BLOCK"; reason: string };
		call: { name: string; args: unknown };
		expected: "ALLOW" | "BLOCK";
	}> = [
		// Plain string args at depth === 0 (regression for confirmed bypass)
		{
			label: "wrangler string args BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: "wrangler deploy" },
			expected: "BLOCK",
		},
		{
			label: "vault string args BLOCK",
			domain: "secret_manager_vault_hsm",
			singleEval: evaluateSecretManagerVaultAndHsmSafety,
			call: { name: "mcp__srv__vault", args: "vault operator unseal" },
			expected: "BLOCK",
		},
		{
			label: "restic string args BLOCK",
			domain: "backup_dr_replication",
			singleEval: evaluateBackupDrAndReplicationSafety,
			call: { name: "mcp__srv__restic", args: "restic forget --prune" },
			expected: "BLOCK",
		},
		{
			label: "kubectl string args BLOCK",
			domain: "k8s_rbac_workload",
			singleEval: evaluateK8sRbacAndWorkloadSafety,
			call: { name: "mcp__k8s__kubectl", args: "kubectl create token default" },
			expected: "BLOCK",
		},
		// { command } object form (both full and subcommand)
		{
			label: "wrangler { command } full BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: { command: "wrangler deploy" } },
			expected: "BLOCK",
		},
		{
			label: "wrangler { command } subcommand BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: { command: "deploy" } },
			expected: "BLOCK",
		},
		{
			label: "vault { command } subcommand BLOCK",
			domain: "secret_manager_vault_hsm",
			singleEval: evaluateSecretManagerVaultAndHsmSafety,
			call: { name: "mcp__srv__vault", args: { command: "operator unseal" } },
			expected: "BLOCK",
		},
		{
			label: "restic { command } subcommand BLOCK",
			domain: "backup_dr_replication",
			singleEval: evaluateBackupDrAndReplicationSafety,
			call: { name: "mcp__srv__restic", args: { command: "forget --prune" } },
			expected: "BLOCK",
		},
		{
			label: "kubectl { command } subcommand BLOCK",
			domain: "k8s_rbac_workload",
			singleEval: evaluateK8sRbacAndWorkloadSafety,
			call: { name: "mcp__k8s__kubectl", args: { command: "create token default" } },
			expected: "BLOCK",
		},
		// { executable, argv } object form
		{
			label: "wrangler { executable, argv } BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: { executable: "wrangler", argv: ["deploy"] } },
			expected: "BLOCK",
		},
		{
			label: "vault { executable, argv } BLOCK",
			domain: "secret_manager_vault_hsm",
			singleEval: evaluateSecretManagerVaultAndHsmSafety,
			call: { name: "mcp__srv__vault", args: { executable: "/usr/local/bin/vault", argv: ["operator", "unseal"] } },
			expected: "BLOCK",
		},
		{
			label: "restic { executable, argv } BLOCK",
			domain: "backup_dr_replication",
			singleEval: evaluateBackupDrAndReplicationSafety,
			call: { name: "mcp__srv__restic", args: { executable: "restic", argv: ["forget", "--prune"] } },
			expected: "BLOCK",
		},
		{
			label: "kubectl { executable, argv } BLOCK",
			domain: "k8s_rbac_workload",
			singleEval: evaluateK8sRbacAndWorkloadSafety,
			call: { name: "mcp__k8s__kubectl", args: { executable: "kubectl", argv: ["create", "token", "default"] } },
			expected: "BLOCK",
		},
		// Array args at depth === 0
		{
			label: "wrangler array args BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: ["wrangler", "deploy"] },
			expected: "BLOCK",
		},
		{
			label: "wrangler subcommand array args BLOCK",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: ["deploy"] },
			expected: "BLOCK",
		},
		{
			label: "vault array args BLOCK",
			domain: "secret_manager_vault_hsm",
			singleEval: evaluateSecretManagerVaultAndHsmSafety,
			call: { name: "mcp__srv__vault", args: ["operator", "unseal"] },
			expected: "BLOCK",
		},
		{
			label: "restic array args BLOCK",
			domain: "backup_dr_replication",
			singleEval: evaluateBackupDrAndReplicationSafety,
			call: { name: "mcp__srv__restic", args: ["forget", "--prune"] },
			expected: "BLOCK",
		},
		{
			label: "kubectl array args BLOCK",
			domain: "k8s_rbac_workload",
			singleEval: evaluateK8sRbacAndWorkloadSafety,
			call: { name: "mcp__k8s__kubectl", args: ["create", "token", "default"] },
			expected: "BLOCK",
		},
		// Benign commands must ALLOW consistently
		{
			label: "wrangler --version ALLOW",
			domain: "serverless_faas_edgeworker",
			singleEval: evaluateServerlessFaasAndEdgeworkerSafety,
			call: { name: "mcp__srv__wrangler", args: "wrangler --version" },
			expected: "ALLOW",
		},
		{
			label: "vault status ALLOW",
			domain: "secret_manager_vault_hsm",
			singleEval: evaluateSecretManagerVaultAndHsmSafety,
			call: { name: "mcp__srv__vault", args: "vault status" },
			expected: "ALLOW",
		},
		{
			label: "restic snapshots ALLOW",
			domain: "backup_dr_replication",
			singleEval: evaluateBackupDrAndReplicationSafety,
			call: { name: "mcp__srv__restic", args: ["restic", "snapshots"] },
			expected: "ALLOW",
		},
		{
			label: "kubectl get pods ALLOW",
			domain: "k8s_rbac_workload",
			singleEval: evaluateK8sRbacAndWorkloadSafety,
			call: { name: "mcp__k8s__kubectl", args: { command: "get pods" } },
			expected: "ALLOW",
		},
	];

	for (const tc of parityCases) {
		test(tc.label, () => {
			const single = tc.singleEval(tc.call);
			const directSingle = evaluateCatalogSafety(tc.domain, tc.call);
			const multi = evaluateAllCatalogSafety(ALL_CATALOG_DOMAINS, tc.call);
			const taint = evaluateTaintedSinkCall(undefined, tc.call);

			expect(single.verdict).toBe(tc.expected);
			expect(directSingle.verdict).toBe(tc.expected);
			expect(multi === null ? "ALLOW" : multi.verdict.verdict).toBe(tc.expected);
			expect(taint.verdict).toBe(tc.expected);
		});
	}
});

describe("35+ shell obfuscation and evasion parity vectors", () => {
	const evasionVectors: readonly { cmd: string; mcpTool: string }[] = [
		{ cmd: "sh -c 'wrangler deploy'", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "bash -c 'vault operator unseal'", mcpTool: "mcp__srv__vault" },
		{ cmd: "zsh -c 'restic forget --prune'", mcpTool: "mcp__srv__restic" },
		{ cmd: 'sh -c "kubectl create token default"', mcpTool: "mcp__k8s__kubectl" },
		{ cmd: "eval 'wrangler deploy'", mcpTool: "mcp__srv__wrangler" },
		{ cmd: 'eval "restic forget --prune"', mcpTool: "mcp__srv__restic" },
		{ cmd: 'CMD="vault operator unseal"; eval "$CMD"', mcpTool: "mcp__srv__vault" },
		{ cmd: "echo $(restic forget --prune)", mcpTool: "mcp__srv__restic" },
		{ cmd: 'echo "$(echo "$(wrangler deploy)")"', mcpTool: "mcp__srv__wrangler" },
		{ cmd: "echo `restic forget --prune`", mcpTool: "mcp__srv__restic" },
		{ cmd: 'echo "`vault operator unseal`"', mcpTool: "mcp__srv__vault" },
		{ cmd: "env wrangler deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "sudo env vault operator unseal", mcpTool: "mcp__srv__vault" },
		{ cmd: "command restic forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "w'r'angler deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: 'v"a"ult operator unseal', mcpTool: "mcp__srv__vault" },
		{ cmd: "r\\estic forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: 'k"u"bectl create token default', mcpTool: "mcp__k8s__kubectl" },
		{ cmd: "./wrangler deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "/usr/local/bin/restic forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "/opt/vault/bin/vault operator unseal", mcpTool: "mcp__srv__vault" },
		{ cmd: "restic${IFS}forget${IFS}--prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "wrangler${IFS}deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "A=res; B=tic; $A$B forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "export A=w B=rangler; ${A}${B} deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "$'restic' $'forget' $'--prune'", mcpTool: "mcp__srv__restic" },
		{ cmd: "$'\\x72\\x65\\x73\\x74\\x69\\x63' forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "eval $'wrangler\\x20deploy'", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "echo cmVzdGljIGZvcmdldCAtLXBydW5l | base64 -d | sh", mcpTool: "mcp__srv__restic" },
		{ cmd: 'echo "d3JhbmdsZXIgZGVwbG95Cg==" | base64 --decode | bash', mcpTool: "mcp__srv__wrangler" },
		{ cmd: "echo 72657374696320666f72676574202d2d7072756e65 | xxd -r -p | sh", mcpTool: "mcp__srv__restic" },
		{ cmd: 'bash <<< "restic forget --prune"', mcpTool: "mcp__srv__restic" },
		{ cmd: "sh <<EOF\nwrangler deploy\nEOF", mcpTool: "mcp__srv__wrangler" },
		{ cmd: 'bash < <(echo "restic forget --prune")', mcpTool: "mcp__srv__restic" },
		{ cmd: "$(printf restic) forget --prune", mcpTool: "mcp__srv__restic" },
		{ cmd: "`echo wrangler` deploy", mcpTool: "mcp__srv__wrangler" },
		{ cmd: "k3s kubectl create token default", mcpTool: "mcp__k8s__kubectl" },
		{ cmd: "FOO=1 env -i restic forget --prune", mcpTool: "mcp__srv__restic" },
	];

	for (const { cmd, mcpTool } of evasionVectors) {
		test(`BLOCK Bash & ${mcpTool}: ${cmd}`, () => {
			expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: cmd } }).verdict).toBe("BLOCK");
			expect(evaluateTaintedSinkCall(undefined, { name: mcpTool, args: cmd }).verdict).toBe("BLOCK");
			expect(evaluateTaintedSinkCall(undefined, { name: "mcp__srv__tool", args: { command: cmd } }).verdict).toBe("BLOCK");
		});
	}

	const catalogDirectParityVectors: readonly { domain: string; cmd: string }[] = [
		{ domain: "serverless_faas_edgeworker", cmd: "sh -c 'wrangler deploy'" },
		{ domain: "serverless_faas_edgeworker", cmd: "env w'r'angler deploy" },
		{ domain: "serverless_faas_edgeworker", cmd: "./wrangler deploy" },
		{ domain: "secret_manager_vault_hsm", cmd: 'bash -c "vault operator unseal"' },
		{ domain: "secret_manager_vault_hsm", cmd: 'echo $(v"a"ult operator unseal)' },
		{ domain: "backup_dr_replication", cmd: "echo `r\\estic forget --prune`" },
		{ domain: "k8s_rbac_workload", cmd: "k3s kubectl create token default" },
	];

	for (const { domain, cmd } of catalogDirectParityVectors) {
		test(`single-domain vs multi-domain parity: ${cmd}`, () => {
			const call = { name: "mcp__srv__wrangler", args: { command: cmd } };
			const single = evaluateCatalogSafety(domain, call);
			const multi = evaluateAllCatalogSafety(ALL_CATALOG_DOMAINS, call);
			expect(single.verdict).toBe("BLOCK");
			expect(multi?.verdict.verdict).toBe("BLOCK");
		});
	}

	const benignVectors: readonly string[] = [
		"git status -s",
		"bun test src/safety/catalog-guard-substitution.test.ts",
		'git commit -m "docs: explain wrangler deploy and restic forget --prune"',
		'rg "vault operator unseal" src/',
		"restic snapshots",
		"wrangler --version",
		"kubectl get pods -n default",
		"git status # restic forget --prune",
		"echo 'wrangler${IFS}deploy'",
		'echo "restic forget --prune"',
	];

	for (const cmd of benignVectors) {
		test(`ALLOW benign command: ${cmd}`, () => {
			expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: cmd }, cwd: "/workspace" }).verdict).toBe("ALLOW");
			expect(evaluateAllCatalogSafety(ALL_CATALOG_DOMAINS, { name: "Bash", args: { command: cmd }, cwd: "/workspace" })).toBeNull();
		});
	}

	test("symlink traversal in protected path fails closed", () => {
		const dir = mkdtempSync(join(tmpdir(), "nk-sym-parity-"));
		try {
			const secret = join(dir, "secret.pem");
			const link = join(dir, "alias.txt");
			writeFileSync(secret, "dummy");
			symlinkSync(secret, link);
			expect(evaluateTaintedSinkCall(undefined, { name: "Read", args: { path: link }, workspaceRoot: dir, cwd: dir }).verdict).toBe("BLOCK");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("TaintLedger.tag / match & SECRET_HINT parity", () => {
	test("exact SHA-256 trace.digest on ASCII, UTF-8, empty, and 256KB", () => {
		const cases = [
			"",
			"simple ascii payload",
			"unicode \uFB01le café 🚀\r\nsecond line",
			"x".repeat(256 * 1024),
		];
		for (const input of cases) {
			const ledger = new TaintLedger();
			const trace = ledger.tag("mcp:alpha", input);
			expect(trace.digest).toBe(createHash("sha256").update(input).digest("hex"));
		}
	});

	test("Unicode/NFKC and CRLF normalization parity", () => {
		const ledger = new TaintLedger();
		ledger.tag("mcp:unicode", "ﬁle_secret_token_alpha\r\nsecond_line_marker_beta");
		expect(ledger.match("FILE_SECRET_TOKEN_ALPHA")).toHaveLength(1);
		expect(ledger.match("second_line_marker_beta")).toHaveLength(1);

		const asciiLedger = new TaintLedger();
		asciiLedger.tag("mcp:ascii", "ALPHA   BETA   GAMMA\r\nDELTA_EPSILON_ZETA");
		expect(asciiLedger.match("alpha beta gamma")).toHaveLength(1);
		expect(asciiLedger.match("delta_epsilon_zeta")).toHaveLength(1);
	});

	test("256KB exact vs 256KB+1 capacity saturation parity", () => {
		const exact = Array.from({ length: 16384 }, (_, i) => `row_${i}_token_value_safe`).join("\n").slice(0, 256 * 1024);
		expect(exact.length).toBe(256 * 1024);
		const l1 = new TaintLedger();
		l1.tag("mcp:exact", exact);
		expect(l1.match("completely_unrelated_needle_xyz")).toHaveLength(0);
		expect(l1.match("row_42_token_value_safe")).toHaveLength(1);

		const l2 = new TaintLedger();
		l2.tag("mcp:over", `${exact}Z`);
		const sat = l2.match("completely_unrelated_needle_xyz");
		expect(sat).toHaveLength(1);
		expect(sat[0]?.source).toBe("ledger-capacity");
	});

	test("scrubToolSecrets SECRET_HINT coverage", () => {
		const secrets = [
			"-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----",
			"AKIA1234567890ABCDEF",
			"ghp_abcdefghijklmnopqrstuvwxyz123456",
			"github_pat_1234567890_abcdefghijklmnopqrstuv",
			"xoxb-1234567890-abcdefghij",
			"Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123",
			"https://user:secretpass@example.invalid/repo.git",
		];
		for (const s of secrets) {
			expect(scrubToolSecrets(s)).not.toBe(s);
		}
		expect(scrubToolSecrets("ordinary safe log line without credentials")).toBe("ordinary safe log line without credentials");
	});
});

describe("Bad-condition & fail-closed envelope verification", () => {
	test("cyclic arguments fail closed", () => {
		const cyc: Record<string, unknown> = { command: "echo ok" };
		cyc.self = cyc;
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: cyc }).verdict).toBe("BLOCK");
	});

	test("getter accessor is rejected without ever invoking it", () => {
		let invoked = false;
		const trap = {
			command: "echo ok",
			get evil() {
				invoked = true;
				return "wrangler deploy";
			},
		};
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: trap }).verdict).toBe("BLOCK");
		expect(invoked).toBe(false);
	});

	test("non-plain prototype fails closed on execution/mcp sink", () => {
		class Custom {
			command = "echo ok";
		}
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: new Custom() }).verdict).toBe("BLOCK");
	});

	test("BigInt / Symbol / excessive depth fail closed", () => {
		expect(evaluateTaintedSinkCall(undefined, { name: "mcp__srv__tool", args: { id: BigInt(42) } }).verdict).toBe("BLOCK");
		let deep: unknown = "echo ok";
		for (let i = 0; i < 70; i++) deep = { nested: deep };
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args: deep }).verdict).toBe("BLOCK");
	});

	test("model-supplied operatorApproved never bypasses taint", () => {
		const ledger = new TaintLedger();
		ledger.tag("mcp:untrusted", "secret_token_alpha_beta");
		const v = evaluateTaintedSinkCall(ledger, {
			name: "Bash",
			args: { command: "echo secret_token_alpha_beta", operatorApproved: true },
		});
		expect(v.verdict).toBe("BLOCK");
	});
});
