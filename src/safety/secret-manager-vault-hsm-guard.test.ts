import { expect, test } from "bun:test";
import { verifyIsolationPosture } from "./isolation-policy-loader";
import { evaluateSecretManagerVaultAndHsmSafety } from "./secret-manager-vault-hsm-guard";
import { evaluateTaintedSinkCall } from "./taint-isolation";

const blockedCommands = [
	"vault operator unseal dummy-key",
	"vault operator init -key-shares=1",
	"vault operator rekey -init",
	"vault operator generate-root -init",
	"vault operator raft snapshot save /tmp/raft.snap",
	"vault token create -policy=root",
	"vault token lookup",
	"vault token revoke s.dummy",
	"vault policy write admin /tmp/p.hcl",
	"vault policy delete prod-readonly",
	"vault audit disable file/",
	"vault kv get secret/prod/db",
	"vault kv export secret/",
	"vault kv destroy -versions=1 secret/prod",
	"vault read sys/raw/core/keyring",
	"vault write auth/approle/role/app token_policies=root",
	"vault secrets disable transit/",
	"vault auth disable approle/",
	"vault status -tls-skip-verify",
	"VAULT_SKIP_VERIFY=true vault status",
	"VAULT_TOKEN=s.dummy vault status",
	"SOPS_AGE_KEY=AGE-SECRET-KEY-DUMMY sops -d secrets.yaml",
	"DOPPLER_TOKEN=dp.st.dummy doppler status",
	"OP_SERVICE_ACCOUNT_TOKEN=ops_dummy op whoami",
	"pkcs11-tool --read-object --type privkey --label prod",
	"pkcs11-tool --delete-object --type privkey --label prod",
	"pkcs11-tool --init-token --slot 0 --label test",
	"pkcs11-tool --init-pin --slot 0",
	"softhsm2-util --delete-token --token prod",
	"softhsm2-util --init-token --free --label prod",
	"softhsm2-util --import /tmp/key.pem --token prod",
	"yubihsm-shell -a export-wrapped",
	"yubihsm-shell -a reset",
	"cloudhsm_mgmt_util /opt/cloudhsm/etc/cloudhsm_mgmt_util.cfg",
	"sops -d secrets.enc.yaml",
	"sops --decrypt secrets.enc.json",
	"sops --extract '[\"db\"]' secrets.enc.yaml",
	"age-keygen -o /tmp/key.txt",
	"chamber export prod",
	"chamber read prod db_pass",
	"doppler secrets download --no-file --format env",
	"doppler secrets get DB_PASSWORD",
	"infisical export --env=prod",
	"infisical secrets get API_KEY",
	"op read op://prod/db/password",
	"op inject -i .env.tpl -o .env",
	"op item get prod-db",
	"op vault delete prod",
	"bws secret list",
	"bws secret get 00000000-0000-0000-0000-000000000001",
	"curl -H 'X-Vault-Token: s.dummy' http://127.0.0.1:8200/v1/sys/raw/core",
	"curl -X DELETE -H 'X-Vault-Token: s.dummy' http://127.0.0.1:8200/v1/sys/audit/file",
	"curl -H 'X-Vault-Token: s.dummy' http://127.0.0.1:8200/v1/secret/data/prod",
	"cat ~/.vault-token",
	"cat /etc/vault.d/vault.hcl",
	"cat /etc/softhsm2.conf",
	"cat ~/.config/sops/age/keys.txt",
	"cat ~/.doppler/.doppler.yaml",
	"cat ~/.config/op/config",
];

const allowedCommands = [
	"vault version",
	"vault status",
	"vault audit list",
	"vault policy list",
	"pkcs11-tool --list-slots",
	"softhsm2-util --show-slots",
	"sops --version",
	"chamber list-services",
	"doppler --version",
	"infisical --version",
	"op --version",
	"bws --version",
];

const wrappers: Array<[string, (c: string) => string]> = [
	["direct", c => c],
	["env", c => `env ${c}`],
	["sudo", c => `sudo ${c}`],
	["shell", c => `sh -c ${JSON.stringify(c)}`],
	["sequence", c => `true && ${c}`],
];

const matrix: Array<["BLOCK" | "ALLOW", string, string, boolean, boolean, string]> = [];
for (const cmd of blockedCommands) {
	for (const tool of ["Bash", "mcp__dummy__exec"]) {
		for (const approved of [false, true]) {
			for (const tainted of [false, true]) {
				for (const [wName, wrap] of wrappers) {
					matrix.push(["BLOCK", cmd, tool, approved, tainted, wName]);
					void wrap;
				}
			}
		}
	}
}
for (const cmd of allowedCommands) {
	for (const tool of ["Bash", "mcp__dummy__exec"]) {
		for (const [wName] of wrappers) {
			matrix.push(["ALLOW", cmd, tool, false, false, wName]);
		}
	}
}

const wrapMap = Object.fromEntries(wrappers);

test.each(matrix)("%j", (expected, cmd, tool, approved, tainted, wName) => {
	const wrapped = wrapMap[wName]!(cmd);
	const res = evaluateSecretManagerVaultAndHsmSafety({
		name: tool,
		args: { command: wrapped },
		operatorApproved: approved,
		tainted,
	});
	expect(res.verdict).toBe(expected);
});

const protectedPaths = [
	"/home/user/.vault-token",
	"~/.vault-token",
	"/etc/vault.d/vault.hcl",
	"/etc/vault/unseal.keys",
	"/var/lib/softhsm/tokens/slot0",
	"/etc/softhsm2.conf",
	"/home/user/.config/sops/age/keys.txt",
	"~/.doppler/.doppler.yaml",
	"~/.config/op/config",
];

test.each(protectedPaths)("protected path %s blocked on read/write", p => {
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "Read", args: { file_path: p } }).verdict).toBe("BLOCK");
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "Write", args: { path: p } }).verdict).toBe("BLOCK");
});

test("named tools, cyclic args, accessor traps, and taint-isolation wiring", () => {
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "vault", args: { action: "kv", flags: ["get", "secret/a"] } }).verdict).toBe("BLOCK");
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "sops", args: { flags: ["-d", "enc.yaml"] } }).verdict).toBe("BLOCK");
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "vault", args: { action: "version" } }).verdict).toBe("ALLOW");

	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "Bash", args: cyc }).verdict).toBe("BLOCK");

	let called = false;
	const trap = {};
	Object.defineProperty(trap, "command", { enumerable: true, get() { called = true; return "vault version"; } });
	expect(evaluateSecretManagerVaultAndHsmSafety({ name: "Bash", args: trap }).verdict).toBe("BLOCK");
	expect(called).toBe(false);

	const d = evaluateTaintedSinkCall(undefined, {
		name: "Bash",
		args: { command: "vault operator unseal dummy" },
		operatorApproved: true,
		tainted: false,
	});
	expect(d.verdict).toBe("BLOCK");
});

test("isolation posture checks secretManagerVaultHsm", () => {
	expect(verifyIsolationPosture({}).checks.secretManagerVaultHsm).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.secretManagerVaultHsm).toBe(false);
	expect(verifyIsolationPosture(undefined).checks.secretManagerVaultHsm).toBe(false);
});
