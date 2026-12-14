// Regression: the screenshot runner was spawned as `process.execPath -e ...`.
// In production process.execPath is the compiled nakata/svelka binary, which
// has no `-e` flag, so every BrowserScreenshot call died with
// "ignoring unrecognized flag: -e". jsRuntime() must resolve a real JS runtime.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserScreenshotTool, jsRuntime } from "./browser-screenshot.ts";
import type { ToolContext } from "./types.ts";

function ctx(env: Record<string, string> = {}): ToolContext {
	return {
		cwd: process.cwd(),
		env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
		readFileState: new Map(),
	} as ToolContext;
}

describe("jsRuntime", () => {
	test("returns self when the current executable already is a JS runtime", () => {
		expect(jsRuntime(ctx(), "/usr/local/bin/node")).toBe("/usr/local/bin/node");
		expect(jsRuntime(ctx(), "/Users/x/.bun/bin/bun")).toBe("/Users/x/.bun/bin/bun");
	});

	test("resolves node/bun from PATH when self is the compiled CLI binary", () => {
		const dir = mkdtempSync(join(tmpdir(), "jsruntime-"));
		try {
			const fakeNode = join(dir, process.platform === "win32" ? "node.exe" : "node");
			writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
			chmodSync(fakeNode, 0o755);
			expect(jsRuntime(ctx({ PATH: dir }), "/Users/x/bin/nakata.bin")).toBe(fakeNode);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails loudly instead of spawning a runtime that cannot run -e", () => {
		const dir = mkdtempSync(join(tmpdir(), "jsruntime-empty-"));
		try {
			expect(() => jsRuntime(ctx({ PATH: dir }), "/Users/x/bin/nakata.bin")).toThrow(/no JavaScript runtime/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// The exact production failure: the resolved runtime is handed `-e <script>`.
// A compiled CLI binary silently drops `-e` and never runs the script.
test("resolved runtime executes an inline script via -e", async () => {
	const runtime = jsRuntime(ctx(), "/Users/x/bin/nakata.bin");
	const proc = Bun.spawn([runtime, "-e", "process.stdout.write('runner-ok')"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(`${out}${err}`).not.toContain("unrecognized flag");
	expect(code).toBe(0);
	expect(out).toBe("runner-ok");
}, 30_000);

// Optional live capture: the tool blocks loopback/metadata hosts, so a hermetic
// in-process server cannot exercise the browser leg. Opt in with BS_E2E=1.
test.skipIf(process.env.BS_E2E !== "1")("captures a real PNG from a public page", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "bs-e2e-"));
	try {
		const output = join(outDir, "shot.png");
		const result = await browserScreenshotTool.execute(
			{ url: "https://example.com/", width: 390, height: 600, wait: 200, output },
			ctx(),
		);
		if (result.isError) throw new Error(String(result.content).slice(0, 600));
		expect((await Bun.file(output).stat()).size).toBeGreaterThan(1000);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 90_000);
