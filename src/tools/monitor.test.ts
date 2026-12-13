import { afterEach, describe, expect, it } from "bun:test";
import { monitorTool } from "./monitor.ts";
import type { ToolContext } from "./types.ts";

const ctx = (
	overrides: Partial<ToolContext> = {},
): ToolContext => ({
	cwd: "/tmp",
	env: {},
	readFileState: new Map(),
	...overrides,
});

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Monitor background detach", () => {
	afterEach(async () => {
		await delay(50);
	});

	it("returns immediately when already detached before any run", async () => {
		const ac = new AbortController();
		ac.abort();
		const res = await monitorTool.execute(
			{ command: "echo nope", intervalSeconds: 1, maxRuns: 20 },
			ctx({ backgroundSignal: ac.signal }),
		);
		expect(res.isError).not.toBe(true);
		expect(res.content).toContain("detached before the first run");
	});

	it("stops scheduling runs once the detach signal fires", async () => {
		const ac = new AbortController();
		// A very slow command keeps the first run in flight so the test can abort
		// mid-loop; the detach check runs right after the command settles.
		const resPromise = monitorTool.execute(
			{ command: "sleep 0.4; echo probing", intervalSeconds: 1, maxRuns: 20 },
			ctx({ backgroundSignal: ac.signal }),
		);
		// Abort shortly after the first run's command finishes (its ~0.4s) but
		// well before the remaining 19 runs would complete.
		setTimeout(() => ac.abort(), 200);
		const res = await resPromise;
		expect(res.isError).not.toBe(true);
		expect(res.content).toContain("[Run 1]");
		expect(res.content).toContain("[detached]");
		expect(res.content).toContain("stopped early");
		expect(res.content).not.toContain("[Run 5]");
	});

	it("finishes all runs when no detach signal is ever fired", async () => {
		const ac = new AbortController();
		const res = await monitorTool.execute(
			{ command: "echo tick", intervalSeconds: 1, maxRuns: 2 },
			ctx({ backgroundSignal: ac.signal }),
		);
		expect(res.isError).not.toBe(true);
		expect(res.content).toContain("[Run 2]");
		expect(res.content).toContain("2 runs");
	});
});
