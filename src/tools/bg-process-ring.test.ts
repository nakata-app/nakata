import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
	dockerUnavailableReason,
	resetDockerAvailabilityCacheForTest,
} from "../sandbox/docker.ts";
import {
	adoptBackground,
	capBuffer,
	getOutput,
	setBackgroundExitListener,
} from "./bg-process.ts";
import { grepTool } from "./grep.ts";

const tempRoots: string[] = [];

afterEach(() => {
	resetDockerAvailabilityCacheForTest();
	setBackgroundExitListener(null);
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("bg-process StreamRing & capBuffer hardening", () => {
	test("retains exact surrogate-safe tail, absolute cursors, and inline exit tail across multi-chunk >1MiB bursts", async () => {
		const CAP = 1_048_576;
		const emoji = "😀";
		const dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10)"]);
		const { id } = adoptBackground("mock-bg", dummy, { stdout: "", stderr: "" });

		let exitTail = "";
		let exitTruncated = false;
		setBackgroundExitListener((info) => {
			if (info.id === id) {
				exitTail = info.stdout ?? "";
				exitTruncated = Boolean(info.outputTruncated);
			}
		});

		// Emit chunks crossing CAP so low surrogate lands exactly on trim boundary.
		const pad = "p".repeat(16_384);
		for (let i = 0; i < 64; i++) {
			dummy.stdout?.emit("data", Buffer.from(pad));
		}
		// Total so far === 1,048,576; emit 1024 chars ending cleanly then straddle emoji at boundary.
		dummy.stdout?.emit("data", Buffer.from(`${"q".repeat(1_023)}${emoji}${"z".repeat(CAP - 1)}`));

		const snap = getOutput(id);
		expect(snap).not.toBeNull();
		expect(snap!.stdout.length).toBeLessThanOrEqual(CAP);
		expect(() => encodeURIComponent(snap!.stdout)).not.toThrow();
		expect(snap!.stdoutCursor).toBe(CAP + 1_023 + 2 + (CAP - 1));

		// Incremental poll past dropped prefix sees only newly appended chunk.
		const marker = "TAIL_MARKER_42";
		dummy.stdout?.emit("data", Buffer.from(marker));
		const delta = getOutput(id, { sinceStdout: snap!.stdoutCursor });
		expect(delta!.stdout).toBe(marker);
		expect(delta!.stdoutCursor).toBe(snap!.stdoutCursor + marker.length);

		await new Promise<void>((resolve) => {
			dummy.once("close", () => resolve());
		});
		expect(exitTruncated).toBe(true);
		expect(exitTail.endsWith(marker)).toBe(true);
		expect(exitTail.length).toBe(2_000);
	});

	test("capBuffer skips concatenating existing when chunk exceeds OUTPUT_CAP_BYTES", () => {
		const CAP = 1_048_576;
		const chunk = `${"😀"}${"x".repeat(CAP - 1)}`; // length = CAP + 1, index 1 is low surrogate
		const out = capBuffer("ignored_prefix".repeat(100), chunk);
		expect(out.length).toBe(CAP - 1);
		expect(() => encodeURIComponent(out)).not.toThrow();
	});
});

describe("dockerUnavailableReason short-TTL cache & invalidation", () => {
	test("caches positive/negative results and invalidates on binary replacement or PATH swap", () => {
		const root = mkdtempSync(join(tmpdir(), "10wh-docker-cache-"));
		tempRoots.push(root);
		const bin = join(root, "docker");
		const counter = join(root, "count.txt");
		writeFileSync(
			bin,
			`#!/bin/sh\necho x >> "${counter}"\nexit 0\n`,
			{ mode: 0o755 },
		);

		const oldPath = process.env.PATH;
		try {
			process.env.PATH = root;
			resetDockerAvailabilityCacheForTest();
			expect(dockerUnavailableReason("alpine:3.20")).toBeNull();
			expect(dockerUnavailableReason("alpine:3.20")).toBeNull();
			expect(dockerUnavailableReason("alpine:3.20")).toBeNull();
			// First call invokes info + image inspect (= 2 invocations); subsequent calls hit cache.
			const afterFirst = readFileSync(counter, "utf8").trim().split("\n").length;
			expect(afterFirst).toBe(2);

			// Replace binary (changes size + mtime/ctime): cache invalidates immediately without TTL wait.
			writeFileSync(
				bin,
				`#!/bin/sh\necho x >> "${counter}"\nexit 1\n`,
				{ mode: 0o755 },
			);
			const nextT = new Date(Date.now() + 2_000);
			utimesSync(bin, nextT, nextT);
			expect(dockerUnavailableReason("alpine:3.20")).toBe("docker daemon is not running");
		} finally {
			process.env.PATH = oldPath;
		}
	});
});

describe("engine maybeYieldToUi burst coalescing & grep sorted parallel stat", () => {
	test("runAgent preserves tool order & results across rapid multi-tool Bash turns", async () => {
		let turn = 0;
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete() {
				turn++;
				if (turn > 4) {
					yield { type: "text", content: "all done" };
					yield { type: "done", stopReason: "stop" };
					return;
				}
				for (let k = 0; k < 5; k++) {
					yield {
						type: "tool_call",
						toolCall: { id: `c-${turn}-${k}`, name: "Bash", input: { command: `echo ${k}` } },
					};
				}
				yield { type: "done", stopReason: "tool_use" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const events: string[] = [];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "sys",
			model: "mock",
			maxTokens: 64,
			tools: [],
			executeTool: async (call) => ({ content: `out:${call.id}` }),
			messages: [{ type: "user", content: "go" }],
			maxTurns: 10,
		})) {
			if (ev.type === "tool_result" && ev.toolResult) {
				events.push(ev.toolResult.content);
			}
		}
		expect(events.length).toBe(20);
		expect(events[0]).toBe("out:c-1-0");
		expect(events[19]).toBe("out:c-4-4");
	});

	test("grepTool files_with_matches preserves newest-first mtime sorting and lexicographic tiebreak", async () => {
		const root = mkdtempSync(join(tmpdir(), "10wh-grep-sort-"));
		tempRoots.push(root);
		mkdirSync(join(root, "sub"));
		const oldest = join(root, "a_oldest.ts");
		const tieB = join(root, "sub", "z_tie.ts");
		const tieA = join(root, "sub", "a_tie.ts");
		const newest = join(root, "z_newest.ts");
		for (const f of [oldest, tieB, tieA, newest]) writeFileSync(f, "FIND_SORT_TOKEN\n");
		const t1 = new Date(1_700_000_000_000);
		const t2 = new Date(1_700_000_100_000);
		const t3 = new Date(1_700_000_200_000);
		utimesSync(oldest, t1, t1);
		utimesSync(tieB, t2, t2);
		utimesSync(tieA, t2, t2);
		utimesSync(newest, t3, t3);

		const res = await grepTool.execute(
			{ pattern: "FIND_SORT_TOKEN", path: root },
			{ cwd: root, env: {}, readFileState: new Map() },
		);
		const text = String(res.content);
		const lines = text.split("\n").slice(1);
		expect(lines).toEqual(["z_newest.ts", "sub/a_tie.ts", "sub/z_tie.ts", "a_oldest.ts"]);
	});
});
