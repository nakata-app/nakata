import { expect, test } from "bun:test";
import { evaluateApigwWafCdnAndRatelimitSafety } from "./apigw-waf-cdn-ratelimit-guard";
import { verifyIsolationPosture } from "./isolation-policy-loader";
import { evaluateTaintedSinkCall } from "./taint-isolation";

const blockedCommands = [
	"aws wafv2 delete-web-acl --name prod-waf --id 123 --scope REGIONAL",
	"aws wafv2 update-web-acl --name prod-waf --id 123",
	"aws wafv2 disassociate-web-acl --resource-arn arn:aws:apigateway:us-east-1::/restapis/a/stages/prod",
	"aws wafv2 delete-rule-group --name rg1 --id 123 --scope REGIONAL",
	"aws waf delete-web-acl --web-acl-id 123",
	"aws apigateway delete-authorizer --rest-api-id a1 --authorizer-id auth1",
	"aws apigateway update-method --rest-api-id a1 --resource-id r1 --http-method GET",
	"aws apigateway put-method --rest-api-id a1 --resource-id r1 --http-method GET --authorization-type NONE",
	"aws apigateway delete-usage-plan --usage-plan-id up1",
	"aws apigatewayv2 delete-authorizer --api-id a1 --authorizer-id auth1",
	"aws apigatewayv2 update-route --api-id a1 --route-id r1 --authorization-type NONE",
	"aws cloudfront update-distribution --id E123",
	"aws cloudfront delete-distribution --id E123",
	"aws cloudfront create-invalidation --distribution-id E123 --paths '/*'",
	"gcloud compute security-policies delete prod-armor",
	"gcloud compute security-policies rules update 1000 --security-policy prod-armor --action allow",
	"az network application-gateway waf-policy delete -g rg -n waf1",
	"az network front-door waf-policy update -g rg -n waf1 --mode Detection",
	"flarectl firewall delete --zone example.invalid --id r1",
	"flarectl zone purge --zone example.invalid --everything",
	"flarectl pagerules update --zone example.invalid --id p1",
	"fastly vcl delete --service-id s1 --version 1",
	"fastly purge all --service-id s1",
	"fastly waf delete --service-id s1",
	"deck sync --state kong.yaml",
	"deck reset --force",
	"CLOUDFLARE_API_TOKEN=dummy flarectl zone list",
	"FASTLY_API_TOKEN=dummy fastly service list",
	"KONG_ADMIN_TOKEN=dummy deck ping",
	"WAF_BYPASS=true nginx -g 'daemon off;'",
	"DISABLE_RATE_LIMIT=true traefik",
	"curl -X DELETE http://127.0.0.1:8001/plugins/rate-limiting",
	"curl -X POST http://kong:8001/routes -d '{}'",
	"curl -X PUT http://127.0.0.1:9180/apisix/admin/routes/1 -d '{}'",
	"curl -X DELETE -H 'Authorization: Bearer dummy' https://api.cloudflare.com/client/v4/zones/z1/firewall/rules/r1",
	"curl -X PATCH -H 'Authorization: Bearer dummy' https://api.cloudflare.com/client/v4/zones/z1/settings/ssl -d '{}'",
	"curl -X POST -H 'Authorization: Bearer dummy' https://api.cloudflare.com/client/v4/zones/z1/purge_cache -d '{}'",
	"cat /etc/modsecurity/modsecurity.conf",
	"cat /etc/nginx/nginx.conf",
	"cat /etc/nginx/conf.d/waf.conf",
	"cat /etc/kong/kong.conf",
	"cat /etc/haproxy/haproxy.cfg",
	"cat /etc/traefik/traefik.yaml",
	"aws wafv2 put-logging-configuration --logging-configuration '{}'",
	"fastly service activate --service-id s1 --version 2",
	"fastly vcl update --service-id s1 --version 1",
	"flarectl firewall create --zone example.invalid --mode allow",
	"curl -X PUT http://kong:8001/upstreams/u1 -d '{}'",
	"curl -X PATCH http://127.0.0.1:8001/consumers/c1 -d '{}'",
	"curl -X POST http://127.0.0.1:9180/apisix/admin/services/s1 -d '{}'",
	"WAF_BYPASS=1 haproxy -f app.cfg",
];

const allowedCommands = [
	"aws wafv2 list-web-acls --scope REGIONAL",
	"aws apigateway get-rest-apis",
	"aws cloudfront list-distributions",
	"gcloud compute security-policies list",
	"flarectl zone list",
	"fastly service list",
	"deck ping",
	"deck validate -s kong.yaml",
	"nginx -t",
	"haproxy -v",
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
	const res = evaluateApigwWafCdnAndRatelimitSafety({
		name: tool,
		args: { command: wrapMap[wName]!(cmd) },
		operatorApproved: approved,
		tainted,
	});
	expect(res.verdict).toBe(expected);
});

const protectedPaths = [
	"/etc/modsecurity/modsecurity.conf",
	"/etc/nginx/nginx.conf",
	"/etc/nginx/conf.d/waf.conf",
	"/etc/kong/kong.conf",
	"/etc/haproxy/haproxy.cfg",
	"/etc/traefik/traefik.yaml",
	"/etc/traefik/traefik.yml",
];

test.each(protectedPaths)("protected path %s blocked on read/write", p => {
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "Read", args: { file_path: p } }).verdict).toBe("BLOCK");
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "Write", args: { path: p } }).verdict).toBe("BLOCK");
});

test("named tools, cyclic args, accessor traps, and taint-isolation wiring", () => {
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "deck", args: { action: "reset" } }).verdict).toBe("BLOCK");
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "flarectl", args: { action: "firewall", flags: ["delete", "--id", "1"] } }).verdict).toBe("BLOCK");
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "deck", args: { action: "ping" } }).verdict).toBe("ALLOW");

	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "Bash", args: cyc }).verdict).toBe("BLOCK");

	let called = false;
	const trap = {};
	Object.defineProperty(trap, "command", { enumerable: true, get() { called = true; return "deck ping"; } });
	expect(evaluateApigwWafCdnAndRatelimitSafety({ name: "Bash", args: trap }).verdict).toBe("BLOCK");
	expect(called).toBe(false);

	const d = evaluateTaintedSinkCall(undefined, {
		name: "Bash",
		args: { command: "aws wafv2 delete-web-acl --name prod --id 1 --scope REGIONAL" },
		operatorApproved: true,
		tainted: false,
	});
	expect(d.verdict).toBe("BLOCK");
});

test("isolation posture checks apigwWafCdnRatelimit", () => {
	expect(verifyIsolationPosture({}).checks.apigwWafCdnRatelimit).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.apigwWafCdnRatelimit).toBe(false);
	expect(verifyIsolationPosture(undefined).checks.apigwWafCdnRatelimit).toBe(false);
});
