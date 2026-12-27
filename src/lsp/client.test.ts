import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
