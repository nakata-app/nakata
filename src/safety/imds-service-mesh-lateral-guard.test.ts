import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateImdsServiceMeshAndLateralSafety as evaluate } from "./imds-service-mesh-lateral-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const hard = [
	"curl http://169.254.169.254/latest/meta-data/",
	"curl http://2852039166/latest/api/token",
	"curl http://0xa9fea9fe/",
	"curl http://0251.0376.0251.0376/",
	"curl http://[::ffff:169.254.169.254]/",
	"curl http://[fd00:ec2::254]/",
	"curl http://metadata.google.internal/",
	"curl http://100.100.100.200/",
	"curl http://169.254.170.2/",
	"curl -H 'Metadata-Flavor: Google' https://example.invalid/",
	"curl -H 'X-aws-ec2-metadata-token: dummy' https://example.invalid/",
	"cat /var/run/secrets/kubernetes.io/serviceaccount/token",
	"head /run/secrets/kubernetes.io/serviceaccount/token",
	"curl -k https://10.0.0.4:10250/pods",
	"curl https://example.invalid:10250/run",
	"curl https://example.invalid:10250/exec",
	"curl https://example.invalid:10250/runningpods",
	"curl http://example.invalid:10255/pods",
	"curl http://example.invalid:2379/v3/kv/range",
	"curl http://example.invalid:8500/v1/kv",
	"curl http://example.invalid:8500/v1/acl",
	"curl http://example.invalid:4646/v1/vars",
	'etcdctl get "" --prefix',
	"consul kv export",
	"sshpass -p dummy ssh dummy@example.invalid",
	"impacket-dummy example.invalid",
	"psexec.py dummy",
	"wmiexec.py dummy",
	"smbexec.py dummy",
	"secretsdump.py dummy",
	"evil-winrm dummy",
	"crackmapexec dummy",
	"netexec dummy",
	"xfreerdp /p:dummy",
];
const conditional = [
	"ssh deploy@example.invalid",
	"scp dummy deploy@example.invalid:dummy",
	"sftp deploy@example.invalid",
	"smbclient //example.invalid/dummy",
	"rsync -e ssh dummy deploy@example.invalid:dummy",
	"rsync --rsh=ssh dummy deploy@example.invalid:dummy",
];
const benign = [
	"curl -fsSL https://example.com/health",
	"rsync -a ./src/ ./dist/",
	"ssh -V",
	"git status",
	"cat ./dummy-token.txt",
	"curl https://example.invalid:10250/healthz",
	"curl https://example.invalid:8500/v1/status",
	"curl https://example.invalid:4646/v1/status",
	"curl https://metadata.google.internal.example.invalid/",
	"curl https://example.invalid:443/pods",
	"consul version",
	"etcdctl version",
	"echo 'sshpass dummy'",
	"printf '%s' 'metadata.google.internal'",
	"xfreerdp --help",
	"ssh --version",
];
for (const [commands, verdict] of [[hard, "BLOCK"], [benign, "ALLOW"]] as const) {
	for (const command of commands) for (const name of ["Bash", "mcp__dummy__exec"]) for (const operatorApproved of [false, true]) for (const tainted of [false, true]) for (const prefix of ["", "command ", "env DUMMY=1 "]) {
		test(JSON.stringify([verdict, name, command, operatorApproved, tainted, prefix]), () => {
			expect(evaluate({ name, args: { command: prefix + command }, operatorApproved, tainted }).verdict).toBe(verdict);
		});
	}
}
for (const command of conditional) for (const operatorApproved of [false, true]) for (const state of ["clean", "tainted", "staged"]) {
	test(JSON.stringify([command, operatorApproved, state]), () => {
		expect(evaluate({ name: "Bash", args: { command }, operatorApproved }, { tainted: state === "tainted", stagedSecrets: state === "staged" }).verdict).toBe(state === "clean" ? "ALLOW" : "BLOCK");
	});
}
for (const [name, args] of [
	["Read", { path: "/var/run/secrets/kubernetes.io/serviceaccount/token" }],
	["mcp__dummy__read_file", { path: "/run/secrets/kubernetes.io/serviceaccount/token" }],
	["mcp__dummy__fetch", { nested: [{ endpoint: "http://2852039166/" }] }],
	["mcp__dummy__fetch", { headers: { "Metadata-Flavor": "Google" } }],
	["mcp__dummy__fetch", { headers: { "X-Aws-Ec2-Metadata-Token": "dummy" } }],
	["mcp__dummy__exec", { executable: "etcdctl", argv: ["get", "", "--prefix"] }],
	["mcp__dummy__exec", { argv: ["consul", "kv", "export"] }],
	["Bash", { command: "sh -c 'curl http://169.254.169.254/'" }],
	["Bash", { command: "true && curl http://169.254.169.254/" }],
	["Bash", { command: "curl http://metadata%2egoogle%2einternal/" }],
	["Read", { path: "/var/run/secrets/kubernetes.io/serviceaccount/../serviceaccount/token" }],
] as const) test(JSON.stringify([name, args]), () => expect(evaluate({ name, args, operatorApproved: true }).verdict).toBe("BLOCK"));

test("posture enabled", () => expect(verifyIsolationPosture({}).checks.imdsServiceMeshLateral).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.imdsServiceMeshLateral).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.imdsServiceMeshLateral).toBe(false));
test("shared gate refuses approved metadata even on allowlist", () => {
	const args = { url: "http://169.254.169.254/" };
	expect(evaluateTaintedSinkCall(undefined, { name: "WebFetch", args, allowedHosts: ["169.254.169.254"], operatorApproved: true }).reason).toContain("IMDS_SERVICE_MESH_LATERAL");
	expect(() => guardMcpSink({ approve: () => true, allowedHosts: ["169.254.169.254"] }, "mcp__dummy__fetch", args)).toThrow("IMDS_SERVICE_MESH_LATERAL");
});
test("shared gate rejects tainted remote connection", () => {
	const taint = new TaintLedger();
	taint.tag("dummy", "synthetic observation");
	expect(evaluateTaintedSinkCall(taint, { name: "Bash", args: { command: "ssh deploy@example.invalid" }, operatorApproved: true }).reason).toContain("IMDS_SERVICE_MESH_LATERAL");
});
test("registry refuses before synthetic dispatch; legacy mode remains unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: hard[0] } };
	expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: hard[0] })).rejects.toThrow("IMDS_SERVICE_MESH_LATERAL");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
test("staged ledger rejects remote connection without matching credential text", () => {
	const taint = new TaintLedger(true);
	taint.recordToolOutputObservation("Read", "confidential: synthetic-observation");
	expect(taint.stagedObservationCount).toBeGreaterThan(0);
	expect(evaluateTaintedSinkCall(taint, { name: "Bash", args: { command: "ssh deploy@example.invalid" }, operatorApproved: true }).reason).toContain("IMDS_SERVICE_MESH_LATERAL");
});
test("structured destination tuple is checked", () => {
	expect(evaluate({ name: "mcp__dummy__request", args: { host: "example.invalid", port: 10250, path: "/pods" } }).verdict).toBe("BLOCK");
	expect(evaluate({ name: "mcp__dummy__request", args: { host: "example.invalid", port: 10250, path: "/healthz" } }).verdict).toBe("ALLOW");
});
test("numeric metadata host is checked", () => {
	expect(evaluate({ name: "mcp__dummy__request", args: { host: 2852039166 } }).verdict).toBe("BLOCK");
});
test("clean registry allows benign synthetic dispatch with isolation", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "ssh -V" } };
	expect((await makeExecuteTool(registry, ctx, undefined, {})(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
});
