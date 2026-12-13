import { expect, test } from "bun:test";
import { verifyIsolationPosture } from "./isolation-policy-loader";
import { evaluateServerlessFaasAndEdgeworkerSafety } from "./serverless-faas-edgeworker-guard";
import { evaluateTaintedSinkCall } from "./taint-isolation";

const blockedCommands = [
	"aws lambda create-function-url-config --function-name api --auth-type NONE",
	"aws lambda update-function-url-config --function-name api --auth-type NONE",
	"aws lambda add-permission --function-name api --principal '*' --action lambda:InvokeFunction",
	"aws lambda update-function-code --function-name api --zip-file fileb://pkg.zip",
	"aws lambda update-function-configuration --function-name api --environment Variables={A=1}",
	"aws lambda publish-layer-version --layer-name rogue --zip-file fileb://layer.zip",
	"aws lambda delete-function --function-name api",
	"aws lambda put-function-event-invoke-config --function-name api --maximum-retry-attempts 0",
	"gcloud functions deploy api --allow-unauthenticated",
	"gcloud functions delete api --quiet",
	"gcloud functions add-invoker-policy-binding api --member=allUsers",
	"gcloud functions add-iam-policy-binding api --member=allUsers --role=roles/cloudfunctions.invoker",
	"az functionapp deployment source config-zip -g rg -n fn --src app.zip",
	"az functionapp delete -g rg -n fn",
	"az functionapp config appsettings set -g rg -n fn --settings A=1",
	"az functionapp keys list -g rg -n fn",
	"sam deploy --no-confirm-changeset",
	"sam delete --no-prompts",
	"sam publish --template packaged.yaml",
	"serverless deploy --stage prod",
	"sls remove --stage prod",
	"sls invoke -f handler",
	"sls rollback -t 123456",
	"func azure functionapp publish myfunc",
	"func azure functionapp fetch-app-settings myfunc",
	"wrangler deploy --env prod",
	"wrangler publish",
	"wrangler delete my-worker",
	"wrangler rollback",
	"wrangler secret put API_KEY",
	"wrangler secret delete API_KEY",
	"wrangler kv key put --binding=KV foo bar",
	"wrangler r2 object put bucket/key --file a.bin",
	"vercel deploy --prod",
	"vercel rm my-app --yes",
	"vercel env pull .env.local",
	"vercel env add SECRET production",
	"netlify deploy --prod",
	"netlify env:set API_KEY dummy",
	"netlify env:unset API_KEY",
	"deno deploy --project=edge main.ts",
	"supabase functions deploy webhook --no-verify-jwt",
	"supabase functions delete webhook",
	"supabase secrets set DB_URL=postgres://dummy",
	"supabase secrets list",
	"CLOUDFLARE_API_TOKEN=cf_dummy wrangler whoami",
	"CF_API_KEY=cf_dummy curl https://api.cloudflare.com",
	"VERCEL_TOKEN=vc_dummy vercel ls",
	"NETLIFY_AUTH_TOKEN=nf_dummy netlify status",
	"DENO_DEPLOY_TOKEN=dd_dummy deno --version",
	"AWS_LAMBDA_FUNCTION_AUTH_NONE=1 sam local start-api",
	"cat ~/.wrangler/config/default.toml",
	"cat ~/.config/.wrangler/config/default.toml",
	"cat ~/.vercel/auth.json",
	"cat ~/.netlify/config.json",
	"cat ~/.serverlessrc",
	"cat ./local.settings.json",
];

const allowedCommands = [
	"wrangler --version",
	"serverless --version",
	"sls --version",
	"sam --version",
	"func --version",
	"vercel --version",
	"netlify --version",
	"deno --version",
	"supabase --version",
	"aws lambda list-functions",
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
	const res = evaluateServerlessFaasAndEdgeworkerSafety({
		name: tool,
		args: { command: wrapMap[wName]!(cmd) },
		operatorApproved: approved,
		tainted,
	});
	expect(res.verdict).toBe(expected);
});

const protectedPaths = [
	"~/.wrangler/config/default.toml",
	"~/.config/.wrangler/config/default.toml",
	"~/.vercel/auth.json",
	"~/.netlify/config.json",
	"~/.serverlessrc",
	"/app/local.settings.json",
];

test.each(protectedPaths)("protected path %s blocked on read/write", p => {
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "Read", args: { file_path: p } }).verdict).toBe("BLOCK");
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "Write", args: { path: p } }).verdict).toBe("BLOCK");
});

test("named tools, cyclic args, accessor traps, and taint-isolation wiring", () => {
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "wrangler", args: { action: "deploy" } }).verdict).toBe("BLOCK");
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "supabase", args: { action: "functions", flags: ["deploy", "hook"] } }).verdict).toBe("BLOCK");
	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "Bash", args: cyc }).verdict).toBe("BLOCK");
	const getterObj = {};
	Object.defineProperty(getterObj, "command", { get() { throw new Error("boom"); }, enumerable: true });
	expect(evaluateServerlessFaasAndEdgeworkerSafety({ name: "Bash", args: getterObj }).verdict).toBe("BLOCK");
	const taint = evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: "supabase functions deploy webhook --no-verify-jwt" }, operatorApproved: true });
	expect(taint.verdict).toBe("BLOCK");
	expect(taint.reason).toContain("SERVERLESS_FAAS_EDGEWORKER");
	const posture = verifyIsolationPosture({ enabled: true });
	expect(posture.checks.serverlessFaasEdgeworker).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.serverlessFaasEdgeworker).toBe(false);
	expect(verifyIsolationPosture(undefined).checks.serverlessFaasEdgeworker).toBe(false);
});
