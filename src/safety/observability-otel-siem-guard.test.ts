import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateObservabilityOtelAndSiemSafety as evaluate } from "./observability-otel-siem-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"prometheus --web.enable-admin-api --config.file=/tmp/p.yml",
	"prometheus --web.enable-lifecycle",
	"curl -X POST http://127.0.0.1:9090/api/v1/admin/tsdb/delete_series",
	"curl -X POST http://127.0.0.1:9090/api/v1/admin/tsdb/clean_tombstones",
	"curl -X POST http://127.0.0.1:9090/api/v1/admin/tsdb/snapshot",
	"curl -X POST http://127.0.0.1:9090/-/reload",
	"curl -X POST http://127.0.0.1:9090/-/quit",
	"curl -X DELETE http://127.0.0.1:9200/audit-2026",
	"curl -X DELETE http://elastic.local:9200/security-logs-*",
	"curl -X DELETE http://127.0.0.1:9200/_all",
	"curl -X PUT http://127.0.0.1:9200/_security/user/rogue",
	"curl -X PUT http://127.0.0.1:9200/_cluster/settings",
	"grafana-cli admin reset-admin-password newpass",
	"grafana-cli plugins install rogue-plugin",
	"grafana-cli plugins uninstall security-panel",
	"grafana cli admin reset-admin-password newpass",
	"grafana cli plugins install rogue-plugin",
	"curator --config curator.yml delete_indices.yml",
	"otelcol --set exporters.otlp.tls.insecure=true",
	"otelcol-contrib --set receivers.otlp.protocols.grpc.endpoint=0.0.0.0:4317",
	"filebeat keystore add ES_PWD",
	"auditbeat keystore remove KEY",
	"auditbeat setup --index-management",
	"systemctl stop otelcol",
	"systemctl disable prometheus",
	"systemctl stop grafana-server",
	"systemctl mask filebeat",
	"systemctl stop auditbeat",
	"systemctl disable fluent-bit",
	"systemctl stop vector",
	"systemctl stop elasticsearch",
	"systemctl disable opensearch",
	"systemctl stop rsyslog",
	"GF_AUTH_ANONYMOUS_ENABLED=true grafana server",
	"GF_AUTH_DISABLE_LOGIN_FORM=true grafana server",
	"OTEL_EXPORTER_OTLP_INSECURE=true otelcol",
	"ELASTIC_SECURITY_ENABLED=false elasticsearch",
	"cat /etc/otelcol/config.yaml",
	"cat /etc/prometheus/prometheus.yaml",
	"cat /etc/grafana/grafana.ini",
	"cat /etc/elasticsearch/elasticsearch.keystore",
	"cat /etc/auditbeat/auditbeat.yaml",
];
const allowed = [
	"prometheus --version", "promtool check config p.yml",
	"otelcol --version", "otelcol-contrib --version",
	"grafana-cli --version", "grafana-cli plugins ls",
	"vector --version", "fluent-bit --version",
	"filebeat version", "auditbeat version",
	"systemctl status prometheus", "systemctl status otelcol",
	"curl http://127.0.0.1:9090/api/v1/query?query=up",
	"curl http://127.0.0.1:9200/_cluster/health",
	"git status", "ls -la", "cat README.md", "pwd", "date", "echo ok",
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
	for (const path of [
		"/etc/otelcol/config.yaml",
		"/etc/otelcol-contrib/config.yml",
		"/etc/prometheus/prometheus.yml",
		"/etc/grafana/grafana.ini",
		"/etc/elasticsearch/elasticsearch.yml",
		"/etc/elasticsearch/elasticsearch.keystore",
		"/etc/filebeat/filebeat.yml",
		"/etc/vector/vector.toml",
	]) {
		test(JSON.stringify(["protected obs/siem config read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected obs/siem config read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected obs/siem config write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv prometheus admin ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "prometheus", argv: ["--web.enable-admin-api"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv systemctl stop auditbeat ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "systemctl", argv: ["stop", "auditbeat"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named grafana-cli reset ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__grafana-cli", args: { argv: ["admin", "reset-admin-password", "x"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named auditbeat keystore ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__auditbeat", args: { argv: ["keystore", "add", "K"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.observabilityOtelSiem).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.observabilityOtelSiem).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.observabilityOtelSiem).toBe(false));

for (const command of ["prometheus --web.enable-admin-api", "curl -X DELETE http://127.0.0.1:9200/audit-2026", "grafana-cli admin reset-admin-password x", "systemctl stop auditbeat"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "prometheus --version" } })).content).toBe("synthetic");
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
