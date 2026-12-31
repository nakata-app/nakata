import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendWaitForFlags,
	bounded,
	boundedInteger,
	type ComputerToolOptions,
	parseCommandResult,
	runRaw,
	validateApp,
	validateKeyCombo,
	validateRef,
	validateSandboxName,
	validateWindowId,
} from "./agent-desktop-runtime.ts";
import type { ToolContext } from "./types.ts";

describe("agent-desktop-runtime validators and result parser", () => {
	test("validateKeyCombo accepts valid modifier combos and rejects duplicates or unknown keys", () => {
		expect(validateKeyCombo("cmd+shift+s")).toBe("cmd+shift+s");
		expect(() => validateKeyCombo("cmd+Cmd+a")).toThrow(/Duplicate/);
		expect(() => validateKeyCombo("super+a")).toThrow(/modifiers/);
		expect(() => validateKeyCombo("badkey")).toThrow(/Unsupported key/);
	});

	test("validateApp, validateRef, validateWindowId, and validateSandboxName enforce boundaries", () => {
		expect(validateApp({ app: "Finder" })).toBe("Finder");
		expect(() => validateApp({ app: "/Applications/Safari.app" })).toThrow(/not a path/);
		expect(validateRef("@s8f3k2p9:e12")).toBe("@s8f3k2p9:e12");
		expect(() => validateRef("e12")).toThrow(/snapshot-qualified/);
		expect(validateWindowId("w-main_1")).toBe("w-main_1");
		expect(() => validateWindowId("bad")).toThrow(/windowId/);
		expect(validateSandboxName("sbx-1")).toBe("sbx-1");
		expect(() => validateSandboxName("-bad")).toThrow(/lowercase/);
	});

	test("appendWaitForFlags enforces mutual exclusion and strict waitTimeoutMs dependency", () => {
		const args: string[] = [];
		expect(appendWaitForFlags(args, { waitFor: "button:OK", waitTimeoutMs: 2500 }, true)).toBe(2500);
		expect(args).toEqual(["--wait-for", "button:OK", "--wait-timeout", "2500"]);
		expect(() => appendWaitForFlags([], { waitFor: "a", waitForGone: "b" })).toThrow(/only one/);
		expect(() => appendWaitForFlags([], { waitTimeoutMs: 2000 }, true)).toThrow(/requires/);
		expect(appendWaitForFlags([], {}, true)).toBe(0);
	});

	test("bounded and boundedInteger preserve exact constraints", () => {
		expect(bounded("a".repeat(30), 10)).toContain("characters omitted");
		expect(boundedInteger(5.9, "count", 1, 1, 10)).toBe(5);
		expect(() => boundedInteger(Number.POSITIVE_INFINITY, "count", 1, 1, 10)).toThrow(/number/);
		expect(() => boundedInteger(99, "count", 1, 1, 10)).toThrow(/between/);
	});

	test("parseCommandResult handles JSON envelopes and plain non-zero exits", () => {
		expect(
			parseCommandResult({
				stdout: JSON.stringify({ ok: true, data: { apps: ["Finder"] } }),
				stderr: "",
				code: 0,
			}),
		).toEqual({
			content: JSON.stringify({ apps: ["Finder"] }, null, 2),
			isError: false,
		});

		const errRes = parseCommandResult({
			stdout: JSON.stringify({ ok: false, error: { code: "denied" } }),
			stderr: "warn",
			code: 0,
		});
		expect(errRes.isError).toBe(true);
		expect(errRes.content).toContain("denied");
		expect(errRes.content).toContain("stderr:\nwarn");

		expect(parseCommandResult({ stdout: "", stderr: "", code: 17 })).toEqual({
			content: "Agent Desktop exited with code 17 and no output.",
			isError: true,
		});
	});
});

describe("agent-desktop-runtime child output decoding", () => {
	test("multi-byte UTF-8 split across data chunks is decoded intact", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adr-utf8-"));
		const bin = join(dir, "fake.sh");
		// Emit the two bytes of "ğ" in separate writes so they arrive as distinct chunks.
		writeFileSync(bin, "#!/bin/sh\nprintf '\\304'\nsleep 0.05\nprintf '\\237'\nsleep 0.05\nprintf 'ok\\n'\n");
		chmodSync(bin, 0o755);
		try {
			const ctx = { cwd: dir, env: {} } as ToolContext;
			const result = await runRaw([], ctx, { binary: bin } as ComputerToolOptions, 5_000);
			expect(result.stdout).toBe("ğok\n");
			expect(result.stdout.includes("\uFFFD")).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
