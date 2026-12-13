import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The real `wire discover` prints a presence glyph before every id, e.g.
// "● 01a10035 @ claude-macmini-ea [online]". WIRE_BIN is fixed at module
// load from SVELKA_WIRE_BIN, so resolve in a child process with a fake binary.
function resolveWith(lines: string[], target: string): { ok: boolean; out: string } {
	const dir = mkdtempSync(join(tmpdir(), "wire-glyph-"));
	const bin = join(dir, "wire");
	writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "discover" ]; then\n${lines.map((l) => `  printf '%s\\n' '${l}'`).join("\n")}\n  exit 0\nfi\nexit 1\n`);
	chmodSync(bin, 0o700);
	const entry = join(import.meta.dir, "wire.ts");
	const result = spawnSync(process.execPath, ["-e",
		`import { resolveOnlineWireTarget } from ${JSON.stringify(entry)}; try { console.log("OK " + resolveOnlineWireTarget(${JSON.stringify(target)}, "http://127.0.0.1:1")); } catch (e) { console.log("ERR " + (e instanceof Error ? e.message : String(e))); }`],
		{ env: { ...process.env, SVELKA_WIRE_BIN: bin }, encoding: "utf8" });
	const out = (result.stdout + result.stderr).trim();
	return { ok: out.startsWith("OK "), out };
}

test("a glyph-prefixed online row still resolves the peer", () => {
	const r = resolveWith(["● 01a10035 @ claude-macmini-ea [online]", "● 01a1000e @ nakata-macmini-10730 [online]"], "01a10035");
	expect(r.out).toBe("OK 01a10035");
});

test("a glyph-prefixed name resolves too", () => {
	const r = resolveWith([`● 01a1000e @ nakata-macmini-${process.pid} [online]`], `nakata-macmini-${process.pid}`);
	expect(r.out).toBe("OK 01a1000e");
});

test("rows without a glyph keep working", () => {
	const r = resolveWith(["01a10035 @ claude-macmini-ea [online]"], "01a10035");
	expect(r.out).toBe("OK 01a10035");
});

test("an offline peer is still refused", () => {
	const r = resolveWith(["○ 01a10035 @ claude-macmini-ea [offline]"], "01a10035");
	expect(r.ok).toBe(false);
	expect(r.out).toContain("not online");
});


test("a legitimate singleton name ending in its fingerprint stays intact", () => {
 const r = resolveWith(["● 01a10035 @ review-01a10035 [online]"], "review-01a10035");
 expect(r.out).toBe("OK 01a10035");
});
test("fingerprint labels on duplicate names resolve as an explicit ambiguity", () => {
 const r = resolveWith(["● 01a10035 @ review-01a10035 [online]", "● 01a10036 @ review-01a10036 [online]"], "review");
 expect(r.ok).toBe(false); expect(r.out).toContain("ambiguous");
});
