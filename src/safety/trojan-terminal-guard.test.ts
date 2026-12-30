import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink, isolateMcpOutput } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";
import { evaluateTrojanAndEnvSafety as evaluate, sanitizeUntrustedTerminalOutput as sanitize, sanitizeTerminalValue } from "./trojan-terminal-guard.ts";

const names = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "mcp__dummy__write", "mcp__dummy__run"];
const controls = [0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xe0000, 0xe0001, 0xe0020, 0xe007e, 0xe007f];
for (const name of names) {
	for (const point of controls) {
		test([name, "Unicode", point.toString(16)].join(" "), () => {
			expect(evaluate({ name, args: { nested: [{ content: ["dummy", String.fromCodePoint(point)].join("") }] }, operatorApproved: true }).verdict).toBe("BLOCK");
		});
	}
	for (const value of ["ğüşıöçİ", "😀❤️", "const dummy = 42;", "日本語", "dummy\n\ttext", "字\u{e0100}"]) {
		test([name, "UTF-8", value].join(" "), () => expect(evaluate({ name, args: { content: value } }).verdict).toBe("ALLOW"));
	}
	test([name, "dense selectors"].join(" "), () => expect(evaluate({ name, args: { content: "字\u{e0100}\u{e01ef}" } }).verdict).toBe("BLOCK"));
}
const unsafe = ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT", "BASH_ENV", "ENV"];
for (const key of unsafe) {
	for (const name of ["Bash", "mcp__dummy__run"]) {
		test([name, "structured", key].join(" "), () => expect(evaluate({ name, args: { nested: { env: { [key]: "dummy" } } } }).verdict).toBe("BLOCK"));
		test([name, "prefix", key].join(" "), () => expect(evaluate({ name, args: { command: [key, "=dummy echo dummy"].join("") } }).verdict).toBe("BLOCK"));
		test([name, "quoted prefix", key].join(" "), () => expect(evaluate({ name, args: { command: ["env ", key, "='dummy' echo dummy"].join("") } }).verdict).toBe("BLOCK"));
	}
}
for (const flag of ["--require dummy", "--import=dummy", "--inspect", "--inspect-brk=0", "-r dummy"]) {
	test(["node structured", flag].join(" "), () => expect(evaluate({ name: "Bash", args: { env: { NODE_OPTIONS: flag } } }).verdict).toBe("BLOCK"));
	test(["node shell", flag].join(" "), () => expect(evaluate({ name: "Bash", args: { command: ['NODE_OPTIONS="', flag, '" echo dummy'].join("") } }).verdict).toBe("BLOCK"));
}
for (const value of ["--max-old-space-size=512", "--no-warnings", ""]) {
	test(["node benign", value].join(" "), () => expect(evaluate({ name: "Bash", args: { env: { NODE_OPTIONS: value } } }).verdict).toBe("ALLOW"));
}
for (const code of [0, 1, 2, 7, 8, 52]) {
	for (const end of ["\x07", "\x1b\\", "\u009c", ""]) {
		test(["OSC", code, JSON.stringify(end)].join(" "), () => expect(sanitize(["a\x1b]", code, ";dummy", end, end ? "b" : ""].join(""))).toBe(end ? "ab" : "a"));
	}
}
for (const prefix of ["\x1bP", "\x1bX", "\x1b^", "\x1b_", "\u0090", "\u0098", "\u009e", "\u009f"]) {
	test(["control string", JSON.stringify(prefix)].join(" "), () => expect(sanitize(["a", prefix, "dummy\x1b\\b"].join(""))).toBe("ab"));
	test(["truncated string", JSON.stringify(prefix)].join(" "), () => expect(sanitize(["a", prefix, "dummy"].join(""))).toBe("a"));
}
for (const sequence of ["\x1b[A", "\x1b[2J", "\x1b[3J", "\x1b[?25l", "\u009b2J", "\x1b[1;1H", "\x1b[2K", "\r", "\b"]) {
	test(["terminal overwrite", JSON.stringify(sequence)].join(" "), () => expect(sanitize(["a", sequence, "b"].join(""))).toBe("ab"));
}
for (const sequence of ["\x1b[0m", "\x1b[31m", "\x1b[38;2;1;2;3m", "\x1b[38:2::1:2:3m"]) {
	test(["SGR", JSON.stringify(sequence)].join(" "), () => expect(sanitize(["ğ", sequence, "ü\n\t😀"].join(""))).toBe(["ğ", sequence, "ü\n\t😀"].join("")));
}
test("plain text unchanged", () => expect(sanitize("ğüşıöçİ 😀\n\t")).toBe("ğüşıöçİ 😀\n\t"));
test("MCP output sanitized with taint and DLP", () => expect(isolateMcpOutput({ taint: new TaintLedger(), dlp: true }, "dummy", { text: "a\x1b]52;dummy\x07\x1b[31mb" })).toEqual({ text: "a\x1b[31mb" }));
test("terminal key collision rejected", () => expect(() => sanitizeTerminalValue({ a: "one", "a\x1b[2J": "two" })).toThrow());
test("shared guard blocks before approval", () => expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__run", { env: { LD_PRELOAD: "dummy" } })).toThrow("TROJAN_TERMINAL"));
test("shared sink rejects Unicode", () => expect(evaluateTaintedSinkCall(undefined, { name: "Write", args: { content: "a\u202eb" } }).verdict).toBe("BLOCK"));
test("native guard before dispatch", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: {} }, { start: () => { starts++; return "dummy"; } }, {});
	await expect(client.callTool("dummy", { env: { BASH_ENV: "dummy" } })).rejects.toThrow("TROJAN_TERMINAL");
	expect(starts).toBe(0);
});
test("registry opt-in output and backwards compatibility", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gen081-dummy-")));
	try {
		const registry = new ToolRegistry();
		registry.register({ name: "Dummy", description: "dummy", inputSchema: { type: "object" }, readOnly: true, async execute() { return { content: "a\x1b[2Jb" }; } });
		const ctx = { cwd: root, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Dummy", input: {} };
		expect((await makeExecuteTool(registry, ctx, undefined, {})(call)).content).toBe("ab");
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("a\x1b[2Jb");
		expect(verifyIsolationPosture({ workspaceRoot: root }).checks.trojanTerminal).toBe(true);
		expect(verifyIsolationPosture(undefined).checks.trojanTerminal).toBe(false);
		for (const path of ["../outside", "/dummy-outside", "$HOME"]) expect(evaluate({ name: "Bash", workspaceRoot: root, args: { env: { PYTHONPATH: path } } }).verdict).toBe("BLOCK");
		expect(evaluate({ name: "Bash", workspaceRoot: root, args: { env: { PYTHONPATH: "dummy" } } }).verdict).toBe("ALLOW");
	} finally { rmSync(root, { recursive: true, force: true }); }
});
test("getter never invoked", () => {
	let called = false;
	const args = Object.defineProperty({}, "env", { enumerable: true, get() { called = true; return {}; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(called).toBe(false);
});
test("truncated sequences, C1 SGR, and large outputs preserve exact semantics", () => {
	expect(sanitize("ok\x1b")).toBe("ok");
	expect(sanitize("ok\x1b[31")).toBe("ok");
	expect(sanitize("ok\x1b]0;unterminated")).toBe("ok");
	expect(sanitize("\u009b31mred\u009b0m", true)).toBe("\x1b[31mred\x1b[0m");
	expect(sanitize("\u009b31mred\u009b0m", false)).toBe("red");
	expect(sanitize("a\r\nb\rc\x00d\x7fe\u0085f")).toBe("a\nbcdef");
	const clean = "line 12345\n".repeat(10_000);
	expect(sanitize(clean)).toBe(clean);
});
