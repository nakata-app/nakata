import { describe, expect, test } from "bun:test";
import { bashTool } from "./bash.ts";
import type { ToolContext } from "./types.ts";

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

describe.skipIf(process.platform === "win32")("Bash deadline with inherited pipes", () => {
	for (const cancel of [false, true]) {
		test(cancel ? "abort returns even when a detached descendant keeps stdout open" : "timeout returns even when a detached descendant keeps stdout open", async () => {
			const controller = new AbortController();
			let descendant: number | undefined;
			let output = "";
			const fixture = `const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4500)"], { detached: true, stdio: ["ignore", 1, 2] }); console.log("descendant=" + child.pid); child.unref();`;
			const start = performance.now();
			try {
				const result = await bashTool.execute({
					command: `${quote(process.execPath)} -e ${quote(fixture)}`,
					// 1.5s, not 300ms: under a loaded machine node can take longer than
					// 300ms to start the fixture, and the deadline fired before the
					// descendant existed (descendant undefined, a flaky failure).
					timeout: cancel ? 10_000 : 1500,
				}, {
					cwd: process.cwd(), env: {}, signal: controller.signal,
					onPartial(chunk) {
						output += chunk;
						const match = /descendant=(\d+)/.exec(output);
						if (match) {
							descendant = Number(match[1]);
							if (cancel) controller.abort();
						}
					},
				} as ToolContext);
				expect(descendant).toBeDefined();
				expect(result.isError).toBe(true);
				expect(result.content).toContain(cancel ? "cancelled" : "timed out after 1500ms");
				// Still well under the descendant's 4.5s lifetime: it did not wait for it.
				expect(performance.now() - start).toBeLessThan(4000);
			} finally {
				if (descendant) {
					try { process.kill(-descendant, "SIGKILL"); } catch { /* already exited */ }
				}
			}
		}, 8000);
	}
});
