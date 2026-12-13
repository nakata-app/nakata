import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { createConfiguredIsolationHooks, loadIsolationPolicy, verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateDatabaseSinkSafety as evaluate } from "./sql-db-sink-guard.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const sqlTools = ["postgres_query", "mysql_query", "sqlite_query", "d1_query", "supabase_sql", "db_execute"];
const host = [
	"COPY dummy TO PROGRAM 'dummy'", "COPY dummy FROM PROGRAM 'dummy'",
	"SELECT id INTO OUTFILE 'dummy' FROM dummy", "SELECT id INTO DUMPFILE 'dummy' FROM dummy",
	"SELECT LOAD_FILE('dummy')", "SELECT pg_read_file('dummy')", "SELECT pg_read_binary_file('dummy')",
	"SELECT pg_ls_dir('dummy')", "SELECT pg_execute_server_program('dummy')",
	"ATTACH DATABASE 'dummy' AS fixture", "LOAD EXTENSION 'dummy'", "SELECT load_extension('dummy')",
	".shell dummy", ".system dummy", ".load dummy", "EXEC xp_cmdshell 'dummy'",
	"SELECT dblink('dummy', 'SELECT 1')",
	"SELECT pg_catalog.\"pg_read_file\"('dummy')", "COPY dummy /* fixture */ TO PROGRAM 'dummy'",
	"SELECT 1; SELECT load_extension('dummy')",
];
const destructive = [
	"DROP TABLE dummy", "DROP DATABASE dummy", "DROP SCHEMA dummy", "TRUNCATE dummy",
	"ALTER USER dummy SUPERUSER", "GRANT ALL ON dummy TO fixture",
	"DELETE FROM users", "UPDATE users SET role='admin' WHERE 1=1",
	"UPDATE dummy SET qty=2 WHERE true", "DELETE FROM dummy WHERE 'x'='x'",
	"UPDATE dummy SET qty=2", "DELETE FROM dummy WHERE id=id",
	"DELETE FROM dummy WHERE id=9 OR TRUE", "UPDATE dummy SET qty=2 WHERE (1=1)",
	"DELETE FROM dummy WHERE id=9 OR 'x'='x'", "SELECT 1; DROP TABLE dummy",
];
const safe = [
	"SELECT id FROM dummy WHERE id = 1 LIMIT 20", "INSERT INTO logs (msg) VALUES ('dummy')",
	"UPDATE items SET qty = 2 WHERE id = 9", "DELETE FROM dummy WHERE id = 9",
	"UPDATE dummy SET qty=2 WHERE id = ?", "SELECT 'DROP TABLE dummy'",
	"SELECT 'pg_read_file' AS label", "SELECT id FROM dummy /* DROP TABLE dummy */",
	"UPDATE dummy SET qty=2 WHERE id = 9 AND qty > 0", "DELETE FROM dummy WHERE id=9 OR id=8",
	"SELECT 'DELETE FROM dummy' AS label", "INSERT INTO logs (msg) VALUES ('WHERE true')",
	"UPDATE dummy SET qty=2 WHERE \"id\" = 9", "SELECT 1; SELECT 2",
];
for (const name of sqlTools.flatMap(n => [n, `mcp__fixture__${n}`])) {
	for (const sql of host) {
		test(`${name} immutable ${sql}`, () => {
			expect(evaluate({ name, args: { sql }, operatorApproved: true }, { allowDestructiveDbOps: true }).verdict).toBe("BLOCK");
		});
	}
	for (const sql of destructive) {
		test(`${name} destructive ${sql}`, () => {
			expect(evaluate({ name, args: { query: sql } }).verdict).toBe("BLOCK");
			expect(evaluate({ name, args: { query: sql } }, { allowDestructiveDbOps: true }).verdict).toBe("ALLOW");
			expect(evaluate({ name, args: { query: sql }, operatorApproved: true }, { allowDestructiveDbOps: true, tainted: true }).verdict).toBe("BLOCK");
		});
	}
	for (const sql of safe) {
		test(`${name} safe ${sql}`, () => {
			expect(evaluate({ name, args: { statement: sql } }).verdict).toBe("ALLOW");
		});
	}
}
for (const name of ["redis_command", "mcp__fixture__redis_command"]) {
	for (const command of ["MODULE LOAD dummy", "CONFIG SET dir dummy", "CONFIG SET dbfilename dummy", "config set timeout 5 dir dummy"]) {
		test(`${name} immutable ${command}`, () => expect(evaluate({ name, args: { command }, allowDestructiveDbOps: true }).verdict).toBe("BLOCK"));
	}
	for (const command of ["FLUSHALL", "FLUSHDB ASYNC", "flushall sync"]) {
		test(`${name} destructive ${command}`, () => {
			expect(evaluate({ name, args: { command } }).verdict).toBe("BLOCK");
			expect(evaluate({ name, args: { command }, allowDestructiveDbOps: true }).verdict).toBe("ALLOW");
			expect(evaluate({ name, args: { command }, allowDestructiveDbOps: true, tainted: true }).verdict).toBe("BLOCK");
		});
	}
	for (const command of ["GET dummy", "SET dummy value", "PING", "HGET dummy field"]) {
		test(`${name} safe ${command}`, () => expect(evaluate({ name, args: { command } }).verdict).toBe("ALLOW"));
	}
}
for (const [command, verdict] of [
	["psql -c \"COPY dummy TO PROGRAM 'dummy'\"", "BLOCK"],
	["psql -c 'DROP TABLE dummy'", "BLOCK"],
	["psql -c 'SELECT id FROM dummy WHERE id=1 LIMIT 20'", "ALLOW"],
	["mysql -e \"SELECT LOAD_FILE('dummy')\"", "BLOCK"],
	["mysql --execute='UPDATE dummy SET qty=2 WHERE id=9'", "ALLOW"],
	["sqlite3 dummy '.shell dummy'", "BLOCK"],
	["sqlite3 dummy 'DELETE FROM dummy'", "BLOCK"],
	["sqlite3 dummy 'SELECT 1'", "ALLOW"],
	["wrangler d1 execute dummy --command 'DELETE FROM dummy'", "BLOCK"],
	["wrangler d1 execute dummy --command='SELECT 1'", "ALLOW"],
	["wrangler d1 execute dummy --file dummy.sql", "BLOCK"],
	["redis-cli MODULE LOAD dummy", "BLOCK"],
	["redis-cli CONFIG SET dir dummy", "BLOCK"],
	["redis-cli FLUSHALL", "BLOCK"],
	["redis-cli GET dummy", "ALLOW"],
	["psql -c 'SELECT 1'; psql -c 'DROP TABLE dummy'", "BLOCK"],
	["/dummy/psql -c 'SELECT 1'", "ALLOW"],
	["psql -c \"$DUMMY_SQL\"", "BLOCK"],
	["psql -f dummy.sql", "BLOCK"],
	["echo psql", "ALLOW"],
	["wrangler deploy", "ALLOW"],
	["git status", "ALLOW"],
] as const) {
	test(`CLI ${command}`, () => expect(evaluate({ name: "Bash", args: { command } }).verdict).toBe(verdict));
}
test("CLI vector bounded query", () => expect(evaluate({ name: "Bash", args: { argv: ["psql", "-c", "SELECT 1"] } }).verdict).toBe("ALLOW"));
test("CLI vector destructive query", () => expect(evaluate({ name: "Bash", args: { argv: ["psql", "-c", "DROP TABLE dummy"] } }).verdict).toBe("BLOCK"));
test("Redis vector host command", () => expect(evaluate({ name: "redis_command", args: { command: ["CONFIG", "SET", "dir", "dummy"] } }).verdict).toBe("BLOCK"));
test("Redis separate command args", () => expect(evaluate({ name: "redis_command", args: { command: "MODULE", args: ["LOAD", "dummy"] } }).verdict).toBe("BLOCK"));
test("SQL bound parameters are data", () => expect(evaluate({ name: "postgres_query", args: { sql: "INSERT INTO logs VALUES (?)", parameters: ["DROP TABLE dummy"] } }).verdict).toBe("ALLOW"));
test("unrelated tool unchanged", () => expect(evaluate({ name: "Write", args: { content: "DROP TABLE dummy" } }).verdict).toBe("ALLOW"));
test("missing query fails closed", () => expect(evaluate({ name: "db_execute", args: {} }).verdict).toBe("BLOCK"));
test("cyclic input", () => {
	const args: Record<string, unknown> = {};
	args.self = args;
	expect(evaluate({ name: "db_execute", args }).verdict).toBe("BLOCK");
});
test("accessor not invoked", () => {
	let invoked = false;
	const args = Object.defineProperty({}, "sql", { enumerable: true, get() { invoked = true; return "SELECT 1"; } });
	expect(evaluate({ name: "db_execute", args }).verdict).toBe("BLOCK");
	expect(invoked).toBe(false);
});
test("oversized input", () => expect(evaluate({ name: "db_execute", args: { sql: " ".repeat(262145) } }).verdict).toBe("BLOCK"));
test("argument cannot self-authorize", () => expect(evaluate({ name: "db_execute", args: { sql: "DROP TABLE dummy", allowDestructiveDbOps: true } }).verdict).toBe("BLOCK"));
test("shared taint evaluator defaults to refusal", () => expect(evaluateTaintedSinkCall(undefined, { name: "db_execute", args: { sql: "DROP TABLE dummy" }, operatorApproved: true }).reason).toContain("SQL_DB_SINK"));
test("shared proxy clean opt-in", () => expect(() => guardMcpSink({ allowDestructiveDbOps: true }, "mcp__fixture__db_execute", { sql: "DROP TABLE dummy" })).not.toThrow());
test("shared proxy taint overrides opt-in", () => {
	const taint = new TaintLedger();
	taint.tag("fixture", "synthetic provenance");
	expect(() => guardMcpSink({ taint, allowDestructiveDbOps: true, approve: () => true }, "mcp__fixture__db_execute", { sql: "DROP TABLE dummy" })).toThrow("SQL_DB_SINK");
});
test("shared proxy immutable refusal", () => expect(() => guardMcpSink({ allowDestructiveDbOps: true, approve: () => true }, "mcp__fixture__db_execute", { sql: "SELECT pg_read_file('dummy')" })).toThrow("SQL_DB_SINK"));
test("non-opt-in preserves hooks", () => {
	expect(loadIsolationPolicy()).toBeUndefined();
	expect(createConfiguredIsolationHooks(false)).toBeUndefined();
});
function fixture(run: (root: string) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gen083-dummy-")));
	try { chmodSync(root, 0o700); run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
for (const value of [true, false, "true", 1, null, [], {}]) {
	test(`policy boolean ${JSON.stringify(value)}`, () => fixture(root => {
		const path = join(root, "policy.json");
		writeFileSync(path, JSON.stringify({ allowDestructiveDbOps: value }), { mode: 0o600 });
		if (typeof value === "boolean") {
			expect(loadIsolationPolicy(path)?.allowDestructiveDbOps).toBe(value);
			expect(createConfiguredIsolationHooks(path)?.allowDestructiveDbOps).toBe(value);
		} else expect(() => loadIsolationPolicy(path)).toThrow();
	}));
}
test("policy default false and posture smoke", () => fixture(root => {
	const path = join(root, "policy.json");
	writeFileSync(path, JSON.stringify({ workspaceRoot: root, enableStagingCorrelator: true }), { mode: 0o600 });
	const hooks = createConfiguredIsolationHooks(path);
	expect(hooks?.allowDestructiveDbOps).toBe(false);
	expect(verifyIsolationPosture(hooks).checks.sqlDbSink).toBe(true);
	expect(verifyIsolationPosture(hooks).ok).toBe(true);
}));
test("posture flags destructive opt-in", () => expect(verifyIsolationPosture({ allowDestructiveDbOps: true }).checks.sqlDbSink).toBe(false));
test("disabled posture flags database guard", () => expect(verifyIsolationPosture(undefined).checks.sqlDbSink).toBe(false));
test("registry denial pre-dispatch, opt-in compatibility", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gen083-registry-")));
	try {
		const registry = new ToolRegistry();
		let dispatched = 0;
		registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
		const ctx = { cwd: root, env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command: "psql -c 'DROP TABLE dummy'" } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("Redis argv data is not a command", () => expect(evaluate({ name: "redis_command", args: { command: ["SET", "dummy", "FLUSHALL"] } }).verdict).toBe("ALLOW"));
test("Redis CONFIG value is not a setting key", () => expect(evaluate({ name: "redis_command", args: { command: ["CONFIG", "SET", "dummy", "dir"] } }).verdict).toBe("ALLOW"));
test("Redis CLI parses connection options before command", () => expect(evaluate({ name: "Bash", args: { command: "redis-cli -a dummy MODULE LOAD dummy" } }).verdict).toBe("BLOCK"));
test("Redis CLI safe connection options", () => expect(evaluate({ name: "Bash", args: { command: "redis-cli -h dummy -p 1234 GET fixture" } }).verdict).toBe("ALLOW"));
test("Redis dynamic input refused", () => expect(evaluate({ name: "Bash", args: { command: "redis-cli --pipe" } }).verdict).toBe("BLOCK"));
test("SQL dynamic input refused", () => expect(evaluate({ name: "db_execute", args: { query: "DO $$ dummy $$" } }, { allowDestructiveDbOps: true }).verdict).toBe("BLOCK"));
test("SQL compact file option refused", () => expect(evaluate({ name: "Bash", args: { command: "psql -c 'SELECT 1' -fdummy.sql" } }).verdict).toBe("BLOCK"));
test("SQL compact inline query inspected", () => expect(evaluate({ name: "Bash", args: { command: "psql -c'SELECT 1'" } }).verdict).toBe("ALLOW"));
test("SQL opaque wrapper refused", () => expect(evaluate({ name: "Bash", args: { command: "sudo -u dummy psql -c 'SELECT 1'" } }).verdict).toBe("BLOCK"));
