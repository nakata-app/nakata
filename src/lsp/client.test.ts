import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspClient, resolveLspCommand } from "./client.ts";
import { LspManager } from "./manager.ts";

describe("LspClient missing binary ENOENT handling", () => {
	test("missing binary throws ENOENT message instead of misleading 'is not writable'", async () => {
		const missing = "nakata-definitely-nonexistent-lsp-binary-9999";
		expect(resolveLspCommand(missing, process.env.PATH)).toBeNull();

		const client = new LspClient({
			name: "missing",
			command: missing,
			args: [],
			env: {},
			extensions: [".go"],
		});
		let caught: (Error & { code?: string }) | null = null;
		try {
			await client.start();
		} catch (err) {
			caught = err as Error & { code?: string };
		} finally {
			client.close();
		}
		expect(caught).not.toBeNull();
		expect(caught?.code).toBe("ENOENT");
		expect(caught?.message).toContain("not found on PATH");
		expect(caught?.message).not.toContain("not writable");
	});

	test("LspManager logs explicit missing server with clean ENOENT message and marks it failed once", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nakata-lsp-test-"));
		const logs: string[] = [];
		try {
			const mgr = new LspManager(cwd);
			mgr.start(
				(msg) => logs.push(msg),
				[{ name: "broken", command: "nakata-missing-explicit-bin", args: [], env: {}, extensions: [".qq"] }],
			);
			expect(await mgr.diagnostics(join(cwd, "a.qq"), "x")).toBeNull();
			expect(await mgr.diagnostics(join(cwd, "b.qq"), "y")).toBeNull();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("not found on PATH");
			expect(logs[0]).not.toContain("not writable");
			mgr.shutdown();
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("LspManager stays silent when an optional built-in default server binary is absent (ENOENT)", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nakata-lsp-default-"));
		const logs: string[] = [];
		const prevPath = process.env.PATH;
		const prevNoDefaults = process.env.SVELKA_LSP_NO_DEFAULTS;
		const prevDebug = process.env.SVELKA_DEBUG;
		process.env.PATH = cwd; // empty temp dir: built-in gopls is absent
		delete process.env.SVELKA_LSP_NO_DEFAULTS;
		delete process.env.SVELKA_DEBUG;
		try {
			const mgr = new LspManager(cwd);
			mgr.start((msg) => logs.push(msg));
			expect(await mgr.diagnostics(join(cwd, "main.go"), "package main\n")).toBeNull();
			expect(logs).toEqual([]);
			mgr.shutdown();
		} finally {
			process.env.PATH = prevPath;
			if (prevNoDefaults !== undefined) process.env.SVELKA_LSP_NO_DEFAULTS = prevNoDefaults;
			if (prevDebug !== undefined) process.env.SVELKA_DEBUG = prevDebug;
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("LspClient stderr decoding", () => {
	test("a multi-byte stderr char split across chunks stays intact in lastStderr", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lsp-stderr-"));
		const script = join(dir, "srv.mjs");
		writeFileSync(
			script,
			`
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		const sep = buf.indexOf("\\r\\n\\r\\n");
		if (sep === -1) return;
		const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
		if (!m) { buf = buf.subarray(sep + 4); continue; }
		const len = Number(m[1]);
		if (buf.length < sep + 4 + len) return;
		const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
		buf = buf.subarray(sep + 4 + len);
		if (msg.method !== "initialize") continue;
		const bytes = Buffer.from("ğ-uyarı", "utf8");
		process.stderr.write(bytes.subarray(0, 1));
		setTimeout(() => {
			process.stderr.write(bytes.subarray(1));
			const resp = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
			process.stdout.write("Content-Length: " + Buffer.byteLength(resp) + "\\r\\n\\r\\n" + resp);
		}, 30);
	}
});
`,
		);
		const client = new LspClient({
			name: "stderr-split",
			command: process.execPath,
			args: [script],
			env: {},
			extensions: [".go"],
		});
		try {
			await client.start();
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(client.lastStderr.includes("\uFFFD")).toBe(false);
			expect(client.lastStderr).toContain("ğ-uyarı");
		} finally {
			client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
