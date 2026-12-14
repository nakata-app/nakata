// M2.5 native helper INTEGRATION test: compile the real Swift helper and drive
// it over the strict JSON-lines protocol. Does NOT require a live ChatGPT/browser
// — it exercises compile + protocol framing + a deterministic failure stage
// (malformed request, version mismatch). The live browser round-trip is the
// separate production E2E.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AX_HELPER_PROTOCOL_VERSION, AX_HELPER_SWIFT } from "./ax-helper.swift.ts";

const isMac = process.platform === "darwin";
function swiftcAvailable(): boolean {
	if (!isMac) return false;
	try {
		execFileSync("/usr/bin/swiftc", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}
const canRun = swiftcAvailable();

// Compile once for the suite.
let bin = "";
if (canRun) {
	const dir = mkdtempSync(join(tmpdir(), "ax-helper-it-"));
	const src = join(dir, "h.swift");
	bin = join(dir, "h");
	writeFileSync(src, AX_HELPER_SWIFT, "utf8");
	try {
		execFileSync("/usr/bin/swiftc", ["-O", src, "-o", bin, "-framework", "ApplicationServices", "-framework", "AppKit"], { stdio: "pipe" });
	} catch (e) {
		bin = ""; // compile failed → skip run tests but keep the compile assertion visible
		console.error("swiftc compile failed:", (e as Error).message);
	}
}

function drive(input: string): { out: string; code: number } {
	const r = spawnSync(bin, [], { input, encoding: "utf8", timeout: 20_000 });
	return { out: r.stdout ?? "", code: r.status ?? -1 };
}

describe("native AX helper — compiles + protocol framing (integration)", () => {
	test.skipIf(!canRun)("the real Swift helper compiles under swiftc", () => {
		expect(bin.length).toBeGreaterThan(0);
		expect(existsSync(bin)).toBe(true);
	});

	test.skipIf(!canRun || !bin)("malformed request → ok:false stage=protocol (one JSON line on stdout)", () => {
		const { out } = drive("{ this is not json\n");
		const line = out.split("\n").find((l) => l.trim().startsWith("{"));
		expect(line).toBeTruthy();
		const res = JSON.parse(line!);
		expect(res.v).toBe(AX_HELPER_PROTOCOL_VERSION);
		expect(res.ok).toBe(false);
		expect(res.stage).toBe("protocol");
	});

	test.skipIf(!canRun || !bin)("version mismatch → ok:false stage=protocol", () => {
		const { out } = drive(`${JSON.stringify({ v: 999, op: "review", nonce: "x", message: "y" })}\n`);
		const res = JSON.parse(out.split("\n").find((l) => l.trim().startsWith("{"))!);
		expect(res.ok).toBe(false);
		expect(res.stage).toBe("protocol");
	});

	test.skipIf(!canRun || !bin)("missing nonce/message → ok:false stage=protocol", () => {
		const { out } = drive(`${JSON.stringify({ v: 1, op: "review" })}\n`);
		const res = JSON.parse(out.split("\n").find((l) => l.trim().startsWith("{"))!);
		expect(res.ok).toBe(false);
		expect(res.stage).toBe("protocol");
	});

	test.skipIf(!canRun || !bin)("stdout carries ONLY the protocol JSON line (diagnostics go to stderr)", () => {
		const { out } = drive("garbage\n");
		const lines = out.split("\n").filter((l) => l.trim().length > 0);
		expect(lines.length).toBe(1);
		expect(lines[0]!.startsWith("{")).toBe(true);
	});

	test.skipIf(canRun)("non-macOS/no-swiftc: helper source still exports a versioned protocol", () => {
		expect(AX_HELPER_PROTOCOL_VERSION).toBe(1);
		expect(AX_HELPER_SWIFT).toContain("AXUIElementCopyAttributeValue");
	});
});
