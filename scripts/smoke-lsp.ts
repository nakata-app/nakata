#!/usr/bin/env bun
// Smoke test: the full LSP client path, end-to-end against a real spawned mock
// language server (scripts/mock-lsp-server.ts). Covers config loading, language
// routing, the LspManager lifecycle (lazy start, didOpen→didChange, push-based
// diagnostics with the settle window), the edit-tool diagnostics seam, and the
// failed-server path. Hermetic: no network, no model, temp dirs only.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageIdForPath, loadLspServers, withDefaultServers } from "../src/lsp/config.ts";
import { LspManager } from "../src/lsp/manager.ts";
import { lspTool } from "../src/tools/lsp.ts";
import { withDiagnostics } from "../src/tools/lsp-diagnostics.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const here = new URL(".", import.meta.url).pathname;
const mockServer = join(here, "mock-lsp-server.ts");
const tmps: string[] = [];
function mkTmp(): string {
	const d = mkdtempSync(join(tmpdir(), "svelka-lsp-"));
	tmps.push(d);
	return d;
}

async function main(): Promise<void> {
	// ── Config loading ─────────────────────────────────────────────────────────
	{
		const home = mkTmp();
		const cwd = mkTmp();
		writeFileSync(
			join(cwd, ".lsp.json"),
			JSON.stringify({
				lspServers: {
					ts: { command: "tssrv", args: ["--stdio"], extensions: ["ts", ".tsx"] },
					noext: { command: "y" }, // no extensions → dropped
					"bad name": { command: "z", extensions: [".x"] }, // bad name → dropped
				},
			}),
		);
		check("project language servers are ignored without explicit trust", loadLspServers(cwd, home).length === 0);
		const oldTrust = process.env.SVELKA_TRUST_PROJECT_LSP;
		process.env.SVELKA_TRUST_PROJECT_LSP = "1";
		const loaded = loadLspServers(cwd, home);
		if (oldTrust === undefined) delete process.env.SVELKA_TRUST_PROJECT_LSP; else process.env.SVELKA_TRUST_PROJECT_LSP = oldTrust;
		check("config: only the valid server loads (noext + bad-name dropped)", loaded.length === 1);
		check("config: server name preserved", loaded[0]?.name === "ts");
		check(
			"config: extensions normalised to lowercase dotted",
			JSON.stringify(loaded[0]?.extensions) === JSON.stringify([".ts", ".tsx"]),
		);

		const bad = mkTmp();
		writeFileSync(join(bad, ".lsp.json"), "{ this is not json");
		check("config: malformed .lsp.json → no servers", loadLspServers(bad, home).length === 0);

		const empty = mkTmp();
		check("config: missing .lsp.json → no servers", loadLspServers(empty, home).length === 0);
	}
		check("langId: .ts → typescript", languageIdForPath("/a/b.ts") === "typescript");
		check("langId: .tsx → typescriptreact", languageIdForPath("/a/b.tsx") === "typescriptreact");
		check("langId: unknown → plaintext", languageIdForPath("/a/b.zzz") === "plaintext");

	// ── Manager end-to-end against the mock server ─────────────────────────────
	{
		const cwd = mkTmp();
		const mgr = new LspManager(cwd);
		mgr.start(() => {}, [
			{ name: "mock", command: "bun", args: [mockServer], env: {}, extensions: [".ts", ".tsx"] },
		]);
		check("manager: hasServers() true with a config", mgr.hasServers());

		const file = join(cwd, "a.ts");
		// First touch: didOpen with an error marker on line 2.
		const r1 = await mgr.diagnostics(file, "const ok = 1;\nLSP_ERR boom\n");
		check("manager: error diagnostic returned", r1 !== null && r1.includes("error"));
		check("manager: diagnostic code surfaced", r1 !== null && r1.includes("MOCK001"));
		check("manager: relative path + 1-based line:col", r1 !== null && r1.includes("a.ts:2:1"));
		check("manager: wrapped in <diagnostics> block", r1 !== null && r1.includes('<diagnostics server="mock">'));

		// Second touch of the SAME file: didChange to clean content → no diagnostics.
		const r2 = await mgr.diagnostics(file, "const ok = 1;\n");
		check("manager: clean re-edit → null (didChange path)", r2 === null);

		// A file with no configured server must never spawn anything → null.
		const r3 = await mgr.diagnostics(join(cwd, "readme.md"), "# hello");
		check("manager: unmatched extension → null", r3 === null);

		mgr.shutdown();
	}

	// ── Built-in default servers (out-of-the-box LSP, CC parity) ───────────────
	{
		const merged = withDefaultServers([]);
		check("defaults: built-ins present when no explicit servers", merged.some((s) => s.name === "typescript"));
		check("defaults: each default declares extensions", merged.every((s) => (s.extensions?.length ?? 0) > 0));

		const explicit = [
			{ name: "typescript", command: "my-tsserver", args: [], env: {}, extensions: [".ts"] },
		];
		const m2 = withDefaultServers(explicit);
		check("defaults: explicit same-name server replaces the default (no dup)", m2.filter((s) => s.name === "typescript").length === 1);
		check("defaults: explicit server stays first (wins extension routing)", m2[0]?.command === "my-tsserver");
		check("defaults: unrelated defaults still appended (e.g. rust-analyzer)", m2.some((s) => s.name === "rust-analyzer"));

		// loadLspServers itself stays pure (no defaults) so config-file semantics hold.
		const emptyHome = mkTmp();
		check("defaults: loadLspServers stays pure (no defaults injected)", loadLspServers(mkTmp(), emptyHome).length === 0);
	}

	// ── Navigation (definition / references / hover / documentSymbol) ──────────
	{
		const cwd = mkTmp();
		const file = join(cwd, "nav.ts");
		writeFileSync(file, "function foo() {\n  const inner = 1;\n  return inner;\n}\nfoo();\n");
		const mgr = new LspManager(cwd);
		mgr.start(() => {}, [
			{ name: "mock", command: "bun", args: [mockServer], env: {}, extensions: [".ts"] },
		]);

		// navigate() takes 0-based positions (the LSP tool converts the 1-based input).
		const def = await mgr.navigate("definition", file, 4, 0);
		check("nav: definition → a location in nav.ts (1-based)", def.includes("nav.ts:1:7") && def.includes("<definition"));

		const refs = await mgr.navigate("references", file, 0, 6);
		check("nav: references → both locations", refs.includes('count="2"') && refs.includes("nav.ts:1:7") && refs.includes("nav.ts:3:1"));

		const hov = await mgr.navigate("hover", file, 0, 9);
		check("nav: hover → the type signature", hov.includes("const foo: number") && hov.includes("<hover>"));

		const syms = await mgr.navigate("documentSymbol", file, 0, 0);
		check("nav: documentSymbol → foo + nested inner with kinds", syms.includes("Function foo") && syms.includes("Variable inner"));

		// workspaceSymbol is a project-wide name search (no position): the file only
		// selects the language server, the query string drives the match.
		const ws = await mgr.navigate("workspaceSymbol", file, 0, 0, "foo");
		check("nav: workspaceSymbol → project-wide symbols with file locations",
			ws.includes("Function foo") && ws.includes("nav.ts:1:7") && ws.includes("<workspaceSymbol"));

		const none = await mgr.navigate("definition", join(cwd, "readme.md"), 0, 0);
		check("nav: unmatched extension → clear message, no result block", none.includes("No language server") && !none.includes("<definition"));

		mgr.shutdown();
	}

	// ── Failed server start is non-fatal ───────────────────────────────────────
	{
		const cwd = mkTmp();
		const mgr = new LspManager(cwd);
		mgr.start(() => {}, [
			{ name: "broken", command: "svelka-no-such-binary-zzz", args: [], env: {}, extensions: [".qq"] },
		]);
		const r = await mgr.diagnostics(join(cwd, "x.qq"), "LSP_ERR");
		check("manager: failed server start → null, no throw", r === null);
		mgr.shutdown();
	}

	// ── Tool seam (withDiagnostics) ────────────────────────────────────────────
	{
		const base = { cwd: "/", env: {}, readFileState: new Map() } as ToolContext;
		const noHook = await withDiagnostics(base, "/a.ts", "x", "DONE");
		check("seam: no hook → message unchanged", noHook.content === "DONE");

		const appended = await withDiagnostics(
			{ ...base, lspDiagnostics: async () => "BLOCK" },
			"/a.ts",
			"x",
			"DONE",
		);
		check("seam: hook block appended", appended.content === "DONE\n\nBLOCK");

		const nullHook = await withDiagnostics(
			{ ...base, lspDiagnostics: async () => null },
			"/a.ts",
			"x",
			"DONE",
		);
		check("seam: null result → message unchanged", nullHook.content === "DONE");

		const throwHook = await withDiagnostics(
			{
				...base,
				lspDiagnostics: async () => {
					throw new Error("server died");
				},
			},
			"/a.ts",
			"x",
			"DONE",
		);
		check("seam: hook throw swallowed → message unchanged", throwHook.content === "DONE");
	}

	// ── LSP tool: input validation + 1-based→0-based dispatch (mock navigate) ──
	{
		// Record every dispatched call (an array dodges the closure-narrowing that a
		// single nullable var would trip); read the most recent with calls.at(-1).
		const calls: { action: string; abs: string; line: number; character: number; query?: string }[] = [];
		const navCtx = {
			cwd: "/proj",
			lspNavigate: async (
				action: string,
				abs: string,
				line: number,
				character: number,
				query?: string,
			) => {
				calls.push({ action, abs, line, character, query });
				return `<${action} ok>`;
			},
		} as unknown as ToolContext;
		const run = (input: Record<string, unknown>, ctx: ToolContext = navCtx) =>
			lspTool.execute(input, ctx);

		check("tool: unknown action rejected", (await run({ action: "frobnicate", file: "a.ts" })).isError === true);
		check("tool: missing file rejected", (await run({ action: "definition", file: "   " })).isError === true);
		check("tool: definition without line/character rejected", (await run({ action: "definition", file: "a.ts" })).isError === true);
		check(
			"tool: no lspNavigate wired → unavailable",
			(await run({ action: "documentSymbol", file: "a.ts" }, { cwd: "/p" } as unknown as ToolContext)).isError === true,
		);

		// documentSymbol needs only file; dispatches at position 0,0.
		const ds = await run({ action: "documentSymbol", file: "a.ts" });
		check(
			"tool: documentSymbol dispatches with no position",
			!ds.isError && calls.at(-1)?.action === "documentSymbol" && calls.at(-1)?.line === 0 && calls.at(-1)?.character === 0,
		);

		// definition: 1-based (3,5) → 0-based (2,4), relative path joined onto cwd.
		await run({ action: "definition", file: "a.ts", line: 3, character: 5 });
		check("tool: 1-based line/char converted to 0-based", calls.at(-1)?.line === 2 && calls.at(-1)?.character === 4);
		check("tool: relative path resolved against cwd", calls.at(-1)?.abs === "/proj/a.ts");

		// workspaceSymbol: query required; positionless; query trimmed.
		check("tool: workspaceSymbol without query rejected", (await run({ action: "workspaceSymbol", file: "a.ts" })).isError === true);
		await run({ action: "workspaceSymbol", file: "a.ts", query: "  foo  " });
		check(
			"tool: workspaceSymbol forwards trimmed query",
			calls.at(-1)?.action === "workspaceSymbol" && calls.at(-1)?.query === "foo",
		);
	}

	for (const d of tmps) {
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	}

	console.error(`\nsmoke-lsp: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
