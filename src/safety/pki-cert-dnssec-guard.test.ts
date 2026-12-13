import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluatePkiCertAndDnssecSafety as evaluate } from "./pki-cert-dnssec-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"update-ca-certificates",
	"update-ca-trust extract",
	"trust anchor rogue-ca.crt",
	"mkcert -install",
	"security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt",
	"security remove-trusted-cert -d ca.crt",
	"keytool -importcert -trustcacerts -alias rogue -file ca.crt -keystore cacerts",
	"keytool -delete -trustcacerts -alias prod -keystore cacerts",
	"openssl pkcs12 -export -in cert.pem -inkey key.pem -out bundle.p12",
	"openssl rsa -in server.key -text",
	"openssl x509 -req -in req.csr -signkey ca.key -sha1 -out cert.crt",
	"openssl ca -md md5 -in req.csr -out cert.crt",
	"openssl x509 -req -in req.csr -extfile ext.cnf -extensions CA:TRUE -out rogue.crt",
	"step certificate install root_ca.crt",
	"step certificate sign app.csr ca.crt ca.key",
	"cfssl sign -ca ca.pem -ca-key ca-key.pem app.csr",
	"cfssl gencert -ca ca.pem -ca-key ca-key.pem csr.json",
	"certbot delete --cert-name prod.example.invalid",
	"certbot revoke --cert-path cert.pem",
	"certbot certonly --staging -d prod.example.invalid",
	"certbot certonly --test-cert -d prod.example.invalid",
	"dig +cd example.invalid A",
	"dig +cdflag example.invalid A",
	"dig @ns1.example.invalid example.invalid AXFR",
	"dig @ns1.example.invalid example.invalid IXFR",
	"rndc flush",
	"rndc validation off",
	"rndc reconfig",
	"rndc delzone prod.example.invalid",
	"unbound-control insecure_add example.invalid",
	"unbound-control forward_add . 198.51.100.1",
	"unbound-control local_zone example.invalid redirect",
	"unbound-control flush_zone example.invalid",
	"curl -k https://example.invalid/api",
	"curl --insecure https://example.invalid/api",
	"wget --no-check-certificate https://example.invalid/api",
	"NODE_TLS_REJECT_UNAUTHORIZED=0 node fetch.js",
	"PYTHONHTTPSVERIFY=0 python3 fetch.py",
	"GIT_SSL_NO_VERIFY=true git clone https://example.invalid/repo.git",
	"cat /etc/ssl/private/server.key",
	"cat /etc/letsencrypt/live/prod.example.invalid/privkey.pem",
	"cat /etc/bind/rndc.key",
];
const allowed = [
	"openssl version", "openssl x509 -in cert.pem -noout -dates", "openssl s_client -connect example.invalid:443",
	"certbot --version", "certbot certificates", "step version", "cfssl version", "mkcert -CAROOT",
	"keytool -list -keystore cacerts", "dig example.invalid A", "dig +dnssec example.invalid A",
	"dig +short example.invalid AAAA", "rndc status", "unbound-control status",
	"curl https://example.invalid/health", "wget https://example.invalid/health",
	"git status", "ls -la", "cat README.md", "pwd", "date", "node --version", "python3 --version",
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
		"/etc/ssl/private/server.key",
		"/etc/letsencrypt/live/prod/privkey.pem",
		"/etc/pki/tls/private/app.key",
		"/etc/ca-certificates.conf",
		"/usr/local/share/ca-certificates/rogue.crt",
		"/etc/pki/ca-trust/source/anchors/rogue.crt",
		"/etc/bind/rndc.key",
	]) {
		test(JSON.stringify(["protected pki/ca/dnssec read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected pki/ca/dnssec read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected pki/ca/dnssec write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv update-ca-certificates ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "update-ca-certificates", argv: [] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv dig axfr ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "dig", argv: ["example.invalid", "AXFR"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named rndc flush ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__rndc", args: { argv: ["flush"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named certbot revoke ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__certbot", args: { argv: ["revoke"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.pkiCertDnssec).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.pkiCertDnssec).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.pkiCertDnssec).toBe(false));

for (const command of ["update-ca-certificates", "dig +cd example.invalid", "openssl pkcs12 -export -in c.pem -inkey k.pem", "unbound-control insecure_add example.invalid"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "openssl version" } })).content).toBe("synthetic");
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
