import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// WIRE_BIN is fixed at module load from SVELKA_WIRE_BIN, so drive the real
// resolver in a child process against a fake `wire discover` binary.
function resolveWith(
	lines: string[],
	target: string,
): { id?: string; online?: boolean; known?: boolean; err?: string } {
	const dir = mkdtempSync(join(tmpdir(), "wire-presence-"));
	const bin = join(dir, "wire");
	writeFileSync(
		bin,
		`#!/bin/sh\nif [ "$1" = "discover" ]; then\n${lines.map((l) => `  printf '%s\\n' '${l}'`).join("\n")}\n  exit 0\nfi\nexit 1\n`,
	);
	chmodSync(bin, 0o700);
	const entry = join(import.meta.dir, "wire.ts");
	const script = `
import { resolveWireTargetWithPresence } from ${JSON.stringify(entry)};
try {
  const r = resolveWireTargetWithPresence(${JSON.stringify(target)}, "http://127.0.0.1:1");
  console.log("OK " + JSON.stringify(r));
} catch (e) {
  console.log("ERR " + (e instanceof Error ? e.message : String(e)));
}`;
	const result = spawnSync(process.execPath, ["-e", script], {
		env: { ...process.env, SVELKA_WIRE_BIN: bin, WIRE_DISCOVER_ALL: "1" },
		encoding: "utf8",
	});
	const out = (result.stdout + result.stderr).trim();
	if (out.startsWith("OK ")) return JSON.parse(out.slice(3));
	return { err: out };
}

const PEERS = ["● 01a10035 @ claude-host-ea [online]", "○ 01a10036 @ proof-claude [offline]"];

test("an offline listed peer resolves with online=false so the send can be queued", () => {
	const r = resolveWith(PEERS, "01a10036");
	expect(r.id).toBe("01a10036");
	expect(r.online).toBe(false);
	expect(r.known).toBe(true);
});

test("an online listed peer resolves with online=true", () => {
	const r = resolveWith(PEERS, "01a10035");
	expect(r.id).toBe("01a10035");
	expect(r.online).toBe(true);
	expect(r.known).toBe(true);
});

test("an offline peer resolvable by name too", () => {
	const r = resolveWith(PEERS, "proof-claude");
	expect(r.id).toBe("01a10036");
	expect(r.online).toBe(false);
});

test("an unknown human name still throws before any journal is written", () => {
	const r = resolveWith(PEERS, "nobody-here");
	expect(r.err).toContain("no online peer named");
});

test("an unlisted hex id resolves as known=false (short-lived peer reply target)", () => {
	const r = resolveWith(PEERS, "3dde8936");
	expect(r.id).toBe("3dde8936");
	expect(r.online).toBe(false);
	expect(r.known).toBe(false);
});