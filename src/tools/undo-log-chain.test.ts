import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUndoLog, type UndoEntry } from "./undo-log.ts";

function logPath(cwd: string, sessionId: string): string {
	return join(cwd, ".svelka", "undo", `${sessionId}.jsonl`);
}

function entry(
	seq: number,
	path: string,
	overrides: Partial<UndoEntry> = {},
): UndoEntry {
	return {
		seq,
		path,
		before: `before-${seq}`,
		after: `after-${seq}`,
		at: `2026-09-16T00:00:0${seq}.000Z`,
		tool: "Write",
		...overrides,
	};
}

describe("undo log v2 chain", () => {
	test("rejects valid-JSON entry tampering before list or undo can trust it", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-tamper-"));
		try {
			const sessionId = "session-tamper";
			const target = join(cwd, "target.txt");
			const log = createUndoLog(cwd, sessionId);
			log.record({
				path: target,
				before: "before",
				after: "after",
				tool: "Write",
			});
			writeFileSync(target, "after", "utf8");

			const path = logPath(cwd, sessionId);
			const frame = JSON.parse(readFileSync(path, "utf8").trim()) as {
				version: number;
				entry: UndoEntry;
			};
			expect(frame.version).toBe(2);
			frame.entry.before = "forged restore payload";
			writeFileSync(path, `${JSON.stringify(frame)}\n`, "utf8");

			expect(() => log.list()).toThrow(/hash chain is broken/);
			expect(() => log.undo()).toThrow(/hash chain is broken/);
			expect(readFileSync(target, "utf8")).toBe("after");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("rejects a chained-to-legacy downgrade inside the same log", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-downgrade-"));
		try {
			const sessionId = "session-downgrade";
			const log = createUndoLog(cwd, sessionId);
			log.record({
				path: join(cwd, "one.txt"),
				before: null,
				after: "one",
				tool: "Write",
			});
			log.record({
				path: join(cwd, "two.txt"),
				before: null,
				after: "two",
				tool: "Write",
			});

			const path = logPath(cwd, sessionId);
			const lines = readFileSync(path, "utf8").trim().split("\n");
			const second = JSON.parse(lines[1] as string) as { entry: UndoEntry };
			writeFileSync(
				path,
				`${lines[0]}\n${JSON.stringify(second.entry)}\n`,
				"utf8",
			);

			expect(() => log.list()).toThrow(/signed-to-legacy downgrade/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("atomically migrates a legacy log before appending a new authoritative entry", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-legacy-"));
		try {
			const sessionId = "session-legacy";
			const path = logPath(cwd, sessionId);
			mkdirSync(join(cwd, ".svelka", "undo"), { recursive: true });
			const legacy = [
				entry(0, join(cwd, "one.txt")),
				entry(1, join(cwd, "two.txt")),
			];
			writeFileSync(
				path,
				`${legacy.map((item) => JSON.stringify(item)).join("\n")}\n`,
				"utf8",
			);

			const log = createUndoLog(cwd, sessionId);
			log.record({
				path: join(cwd, "three.txt"),
				before: null,
				after: "three",
				tool: "Write",
			});

			const frames = readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { version: number; entry: UndoEntry });
			expect(frames).toHaveLength(3);
			expect(frames.every((frame) => frame.version === 2)).toBe(true);
			expect(log.list().map((item) => item.seq)).toEqual([0, 1, 2]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("binds a chained log to its session so copying it cannot authorize another session", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-session-bind-"));
		try {
			const source = createUndoLog(cwd, "session-a");
			source.record({
				path: join(cwd, "target.txt"),
				before: null,
				after: "new",
				tool: "Write",
			});
			const copied = readFileSync(logPath(cwd, "session-a"), "utf8");
			writeFileSync(logPath(cwd, "session-b"), copied, "utf8");

			const other = createUndoLog(cwd, "session-b");
			expect(() => other.list()).toThrow(/hash chain is broken/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("re-chains and re-sequences remaining records after n-th-most-recent undo", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-nth-"));
		try {
			const sessionId = "session-nth";
			const targets = [0, 1, 2].map((index) => join(cwd, `${index}.txt`));
			const log = createUndoLog(cwd, sessionId);
			for (let index = 0; index < targets.length; index++) {
				const target = targets[index] as string;
				log.record({
					path: target,
					before: `before-${index}`,
					after: `after-${index}`,
					tool: "Write",
				});
				writeFileSync(target, `after-${index}`, "utf8");
			}

			const undone = log.undo(2);
			expect(undone?.path).toBe(targets[1]);
			expect(readFileSync(targets[1] as string, "utf8")).toBe("before-1");
			expect(readFileSync(targets[0] as string, "utf8")).toBe("after-0");
			expect(readFileSync(targets[2] as string, "utf8")).toBe("after-2");
			expect(log.list().map((item) => item.seq)).toEqual([0, 1]);

			const frames = readFileSync(logPath(cwd, sessionId), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { version: number });
			expect(frames).toHaveLength(2);
			expect(frames.every((frame) => frame.version === 2)).toBe(true);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("stat-validated state cache invalidates immediately on external in-place tampering", () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-chain-cache-tamper-"));
		try {
			const sessionId = "session-cache-tamper";
			const log = createUndoLog(cwd, sessionId);
			for (let i = 0; i < 5; i++) {
				log.record({
					path: join(cwd, `${i}.txt`),
					before: `before-${i}`,
					after: `after-${i}`,
					tool: "Write",
				});
			}
			expect(log.size()).toBe(5);

			// Tamper with a single character keeping exact same byte length
			const path = logPath(cwd, sessionId);
			const lines = readFileSync(path, "utf8").split("\n");
			lines[2] = lines[2]!.replace("before-2", "forged-2");
			writeFileSync(path, lines.join("\n"), "utf8");

			expect(() => log.size()).toThrow(/hash chain is broken/);
			expect(() =>
				log.record({
					path: join(cwd, "next.txt"),
					before: null,
					after: "next",
					tool: "Write",
				}),
			).toThrow(/hash chain is broken/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
