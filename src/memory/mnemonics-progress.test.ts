import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatMnemonicsProgress,
	parseProgressChunk,
	progressLineForwarder,
	startLogTail,
	type MnemonicsProgress,
} from "./mnemonics-progress.ts";

describe("mnemonics progress", () => {
	test("parses the newest tqdm frame from a \\r-delimited chunk", () => {
		const chunk =
			"\rLoading weights:   0%|          | 0/391 [00:00<?, ?it/s]\rLoading weights:  45%|████▍     | 175/391 [00:00<00:00]\r";
		expect(parseProgressChunk(chunk)).toEqual({ label: "Loading weights", pct: 45 });
	});

	test("ignores non-progress output", () => {
		expect(parseProgressChunk("INFO: Uvicorn running on http://127.0.0.1:7810\n")).toBeNull();
	});

	test("formats a bar", () => {
		expect(formatMnemonicsProgress({ label: "Loading weights", pct: 50 })).toBe(
			"memory · Loading weights █████░░░░░ 50%",
		);
	});

	test("tail emits only frames appended after start and stops at 100%", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mnem-tail-"));
		const file = join(dir, "daemon.log");
		writeFileSync(file, "\rLoading weights:  99%|old\r");
		const seen: MnemonicsProgress[] = [];
		const stop = startLogTail(file, { intervalMs: 10, durationMs: 2000, emit: (p) => seen.push(p) });
		appendFileSync(file, "\rLoading weights:  45%|x\r");
		await new Promise((r) => setTimeout(r, 80));
		appendFileSync(file, "\rLoading weights: 100%|x\r");
		await new Promise((r) => setTimeout(r, 80));
		stop();
		expect(seen.map((p) => p.pct)).toEqual([45, 100]);
	});

	test("parses git-style Loading files percentage frames", () => {
		expect(parseProgressChunk("\rLoading files:  45% (9/20)\r")).toEqual({
			label: "Loading files",
			pct: 45,
		});
	});

	test("forwarder emits in-place \\r progress updates and seals at 100%", () => {
		const out: string[] = [];
		const fwd = progressLineForwarder((c) => out.push(c));
		fwd("warming up\n");
		fwd("\rLoading weights:   0%|\r");
		fwd("\rLoading weights:   0%|\r");
		fwd("\rLoading weights:  45%|\r");
		fwd("\rLoading weights: 100%|\r");
		expect(out).toEqual([
			"Loading weights ░░░░░░░░░░ 0%",
			"\rLoading weights █████░░░░░ 45%",
			"\rLoading weights ██████████ 100%\n",
		]);
	});
});
