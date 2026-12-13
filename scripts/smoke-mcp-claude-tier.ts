// Smoke tests for loadMcpServers: ~/.claude/mcp.json tier (new in main).
// Precedence: global < claude < svelka < project.
// Hermetic: tmpdir injection via the `home` parameter.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/mcp/config.ts";

let passed = 0;
let failed = 0;

function check(label: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) === JSON.stringify(expected)) {
		console.log(`  ok  ${label}`);
		passed++;
	} else {
		console.error(`  FAIL ${label}`);
		console.error(`       got:      ${JSON.stringify(got)}`);
		console.error(`       expected: ${JSON.stringify(expected)}`);
		failed++;
	}
}

function ok(label: string, cond: boolean): void {
	check(label, cond, true);
}

function writeMcp(dir: string, subfolder: string | null, servers: Record<string, { command: string }>) {
	if (subfolder) {
		const base = join(dir, subfolder);
		mkdirSync(base, { recursive: true });
		writeFileSync(join(base, "mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
	} else {
		// global (~/.mcp.json) and project (<cwd>/.mcp.json) use dot-prefixed filenames
		writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
	}
}

// ── 1. ~/.claude/mcp.json standalone ─────────────────────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-claude-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-claude-proj-"));
	try {
		writeMcp(home, ".claude", { claudeonly: { command: "claude-server" } });
		const servers = loadMcpServers(proj, home);
		ok("claude tier: server loaded", servers.some((s) => s.name === "claudeonly"));
		ok("claude tier: correct command", servers.find((s) => s.name === "claudeonly")?.command === "claude-server");
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 2. Precedence: global < claude ────────────────────────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-prec-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-prec-proj-"));
	try {
		writeMcp(home, null, { shared: { command: "global-cmd" } });
		writeMcp(home, ".claude", { shared: { command: "claude-cmd" } });
		const servers = loadMcpServers(proj, home);
		check("claude overrides global", servers.find((s) => s.name === "shared")?.command, "claude-cmd");
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 3. Precedence: claude < svelka ────────────────────────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-svelka-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-svelka-proj-"));
	try {
		writeMcp(home, ".claude", { shared: { command: "claude-cmd" } });
		writeMcp(home, ".svelka", { shared: { command: "svelka-cmd" } });
		const servers = loadMcpServers(proj, home);
		check("svelka overrides claude", servers.find((s) => s.name === "shared")?.command, "svelka-cmd");
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 4. Anti-shadowing: untrusted project cannot override claude; trusted can ──
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-proj-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-proj-dir-"));
	const prevTrust = process.env.SVELKA_TRUST_PROJECT_MCP;
	try {
		delete process.env.SVELKA_TRUST_PROJECT_MCP;
		writeMcp(home, ".claude", { shared: { command: "claude-cmd" } });
		writeMcp(proj, null, { shared: { command: "project-cmd" } });
		const servers = loadMcpServers(proj, home);
		check("untrusted project does not shadow claude", servers.find((s) => s.name === "shared")?.command, "claude-cmd");
		process.env.SVELKA_TRUST_PROJECT_MCP = "1";
		const trusted = loadMcpServers(proj, home);
		check("trusted project overrides claude", trusted.find((s) => s.name === "shared")?.command, "project-cmd");
	} finally {
		if (prevTrust === undefined) delete process.env.SVELKA_TRUST_PROJECT_MCP;
		else process.env.SVELKA_TRUST_PROJECT_MCP = prevTrust;
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 5. Full merge: all four tiers co-exist ────────────────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-full-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-full-proj-"));
	const prevTrust = process.env.SVELKA_TRUST_PROJECT_MCP;
	try {
		delete process.env.SVELKA_TRUST_PROJECT_MCP;
		writeMcp(home, null, { ga: { command: "global-a" }, shared: { command: "global-shared" } });
		writeMcp(home, ".claude", { ca: { command: "claude-a" }, shared: { command: "claude-shared" } });
		writeMcp(home, ".svelka", { sa: { command: "svelka-a" }, shared: { command: "svelka-shared" } });
		writeMcp(proj, null, { pa: { command: "project-a" }, shared: { command: "project-shared" } });
		const servers = loadMcpServers(proj, home);
		const names = servers.map((s) => s.name);
		ok("all four unique servers present", ["ga", "ca", "sa", "pa"].every((n) => names.includes(n)));
		ok("shared appears exactly once", names.filter((n) => n === "shared").length === 1);
		check("svelka wins shared over untrusted project", servers.find((s) => s.name === "shared")?.command, "svelka-shared");
		process.env.SVELKA_TRUST_PROJECT_MCP = "1";
		const trusted = loadMcpServers(proj, home);
		check("trusted project wins shared", trusted.find((s) => s.name === "shared")?.command, "project-shared");
	} finally {
		if (prevTrust === undefined) delete process.env.SVELKA_TRUST_PROJECT_MCP;
		else process.env.SVELKA_TRUST_PROJECT_MCP = prevTrust;
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 6. Missing ~/.claude/mcp.json: no error ───────────────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-noclaude-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-noclaude-proj-"));
	try {
		// No .claude dir at all
		const servers = loadMcpServers(proj, home);
		ok("no .claude/mcp.json: no crash", Array.isArray(servers));
		ok("no .claude/mcp.json: returns empty list", servers.length === 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── 7. Malformed ~/.claude/mcp.json: skipped silently ────────────────────────
{
	const home = mkdtempSync(join(tmpdir(), "svelka-mcp-bad-"));
	const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-bad-proj-"));
	try {
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(join(home, ".claude", "mcp.json"), "not valid json", "utf8");
		const servers = loadMcpServers(proj, home);
		ok("malformed claude mcp.json: no crash", Array.isArray(servers));
		ok("malformed claude mcp.json: returns empty", servers.length === 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
}

// ── summary ───────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
