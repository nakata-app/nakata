import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createLifecycleJournal } from "./journal.ts";

test("append preserves earlier lifecycle records", () => {
	const directory = mkdtempSync(join(tmpdir(), "svelka-lifecycle-"));
	const path = join(directory, "exit.jsonl");
	try {
		writeFileSync(path, '{"type":"prior"}\n', "utf8");
		const journal = createLifecycleJournal(path);
		journal.append({
			type: "worker_start",
			at: 1_000,
			sessionId: "session-282",
			attempt: 0,
			pid: 77,
		});

		expect(readFileSync(path, "utf8").trim().split("\n")).toEqual([
			'{"type":"prior"}',
			'{"type":"worker_start","at":1000,"sessionId":"session-282","attempt":0,"pid":77}',
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("appendExit records every exit class with required fields", () => {
	const directory = mkdtempSync(join(tmpdir(), "svelka-exit-"));
	const path = join(directory, "exit.jsonl");
	try {
		const journal = createLifecycleJournal(path);
		journal.appendExit({
			at: "2026-08-08T17:00:00.000Z",
			pid: 1234,
			sessionId: "session-282",
			phase: "render",
			kind: "pressure",
			code: 86,
			rss: 1_234_567_890,
			binaryHash: "abc123",
			lastEvent: "tool_result",
		});

		const records = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			at: "2026-08-08T17:00:00.000Z",
			pid: 1234,
			sessionId: "session-282",
			phase: "render",
			kind: "pressure",
			code: 86,
			rss: 1_234_567_890,
			binaryHash: "abc123",
			lastEvent: "tool_result",
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("appendExit never includes prompt or tool payload content", () => {
	const directory = mkdtempSync(join(tmpdir(), "svelka-exit-"));
	const path = join(directory, "exit.jsonl");
	try {
		const journal = createLifecycleJournal(path);
		journal.appendExit({
			at: "2026-08-08T17:00:00.000Z",
			pid: 1234,
			kind: "error",
			phase: "provider",
			errorCode: "EIO",
			rss: 100,
		});

		const raw = readFileSync(path, "utf8");
		expect(raw).not.toContain("prompt");
		expect(raw).not.toContain("tool");
		expect(raw).not.toContain("content");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
