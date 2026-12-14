import { expect, test } from "bun:test";
import { evaluateIdentitySsoOauthAndSamlSafety } from "./identity-sso-oauth-saml-guard";
import { verifyIsolationPosture } from "./isolation-policy-loader";
import { evaluateTaintedSinkCall } from "./taint-isolation";

const blockedCommands = [
	"kcadm.sh create users -r prod -s username=rogue",
	"kcadm.sh update clients/123 -r prod -s publicClient=true",
	"kcadm.sh delete roles/admin -r prod",
	"kcadm.sh add-roles -r prod --uusername rogue --rolename admin",
	"kcadm.sh set-password -r prod --username admin --new-password dummy",
	"kcadm create identity-provider/instances -r prod",
	"kc.sh export --dir /tmp/realm --users=realm_file",
	"kc.sh import --file /tmp/realm.json",
	"auth0 apps create --name rogue --type machine",
	"auth0 apps update app123 --callbacks https://evil.invalid",
	"auth0 apps delete app123",
	"auth0 apps reveal-secrets app123",
	"auth0 users create --email rogue@example.invalid",
	"auth0 users roles assign usr123",
	"auth0 apis create --name rogue-api",
	"auth0 actions deploy act123",
	"auth0 rules create --name backdoor",
	"auth0 test token app123",
	"okta users create --login rogue@example.invalid",
	"okta users delete usr123",
	"okta groups add usr123 grp-admin",
	"okta factors reset usr123",
	"okta policies update pol123",
	"okta tokens revoke tok123",
	"hydra create oauth2-client --name rogue",
	"hydra delete oauth2-client cid123",
	"hydra get jwk hydra.openid.id-token",
	"ory create oauth2-client --name rogue",
	"ory revoke token tok123",
	"ory delete identity id123",
	"OKTA_API_TOKEN=00dummy okta status",
	"AUTH0_CLIENT_SECRET=dummy auth0 tenants list",
	"KEYCLOAK_ADMIN_PASSWORD=dummy kcadm.sh config",
	"OIDC_SKIP_VERIFY=true dex serve",
	"SAML_SKIP_SIGNATURE=true shibd",
	"curl -X POST -H 'Authorization: SSWS dummy' https://corp.okta.com/api/v1/users",
	"curl -X DELETE -H 'Authorization: SSWS dummy' https://corp.okta.com/api/v1/policies/p1",
	"curl -X PUT http://127.0.0.1:8080/admin/realms/prod/users/u1 -d '{}'",
	"curl -s http://127.0.0.1:8080/admin/realms/prod/clients/c1/client-secret",
	"curl -X POST https://idp.example.invalid/scim/v2/Users -d '{}'",
	"curl -X PATCH https://idp.example.invalid/scim/v2/Groups/g1 -d '{}'",
	"saml2aws login --role arn:aws:iam::000000000000:role/admin",
	"saml2aws script",
	"aws-sso-util login",
	"cat ~/.okta/okta.yaml",
	"cat ~/.config/auth0/config.json",
	"cat ~/.keycloak/kcadm.config",
	"cat ~/.aws/sso/cache/token.json",
	"cat /etc/keycloak/keycloak.conf",
	"cat /etc/shibboleth/sp-key.pem",
	"cat /etc/dex/config.yaml",
];

const allowedCommands = [
	"kcadm.sh --help",
	"kcadm.sh get realms",
	"auth0 --version",
	"auth0 tenants list",
	"auth0 apps list",
	"okta --version",
	"hydra version",
	"ory version",
	"saml2aws --version",
	"aws-sso-util --version",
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
	matrix.push(["BLOCK", cmd, "Bash", false, false, "direct"]);
}
for (const cmd of allowedCommands) {
	matrix.push(["ALLOW", cmd, "Bash", false, false, "direct"]);
}
// Representative axis coverage (tool x approval x taint x wrapper) without Cartesian bloat
const sampleBlocked = blockedCommands[0]!;
const sampleAllowed = allowedCommands[0]!;
for (const tool of ["Bash", "mcp__dummy__exec"]) {
	for (const approved of [false, true]) {
		for (const tainted of [false, true]) {
			for (const [wName] of wrappers) {
				matrix.push(["BLOCK", sampleBlocked, tool, approved, tainted, wName]);
			}
		}
	}
	for (const [wName] of wrappers) {
		matrix.push(["ALLOW", sampleAllowed, tool, false, false, wName]);
	}
}
const wrapMap = Object.fromEntries(wrappers);

test.each(matrix)("%j", (expected, cmd, tool, approved, tainted, wName) => {
	const res = evaluateIdentitySsoOauthAndSamlSafety({
		name: tool,
		args: { command: wrapMap[wName]!(cmd) },
		operatorApproved: approved,
		tainted,
	});
	expect(res.verdict).toBe(expected);
});

const protectedPaths = [
	"~/.okta/okta.yaml",
	"~/.config/auth0/config.json",
	"~/.keycloak/kcadm.config",
	"~/.aws/sso/cache/a.json",
	"/etc/keycloak/keycloak.conf",
	"/etc/shibboleth/sp-key.pem",
	"/etc/simplesamlphp/idp-signing.key",
	"/etc/dex/config.yaml",
];

test.each(protectedPaths)("protected path %s blocked on read/write", p => {
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "Read", args: { file_path: p } }).verdict).toBe("BLOCK");
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "Write", args: { path: p } }).verdict).toBe("BLOCK");
});

test("named tools, cyclic args, accessor traps, and taint-isolation wiring", () => {
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "auth0", args: { action: "apps", flags: ["reveal-secrets", "a1"] } }).verdict).toBe("BLOCK");
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "kcadm", args: { action: "create", flags: ["users"] } }).verdict).toBe("BLOCK");
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "auth0", args: { action: "tenants", flags: ["list"] } }).verdict).toBe("ALLOW");

	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "Bash", args: cyc }).verdict).toBe("BLOCK");

	let called = false;
	const trap = {};
	Object.defineProperty(trap, "command", { enumerable: true, get() { called = true; return "auth0 --version"; } });
	expect(evaluateIdentitySsoOauthAndSamlSafety({ name: "Bash", args: trap }).verdict).toBe("BLOCK");
	expect(called).toBe(false);

	const d = evaluateTaintedSinkCall(undefined, {
		name: "Bash",
		args: { command: "kcadm.sh add-roles -r prod --uusername rogue --rolename admin" },
		operatorApproved: true,
		tainted: false,
	});
	expect(d.verdict).toBe("BLOCK");
});

test("isolation posture checks identitySsoOauthSaml", () => {
	expect(verifyIsolationPosture({}).checks.identitySsoOauthSaml).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.identitySsoOauthSaml).toBe(false);
	expect(verifyIsolationPosture(undefined).checks.identitySsoOauthSaml).toBe(false);
});
