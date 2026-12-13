import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../types.ts";
import { createUndoLog } from "../../tools/undo-log.ts";
import { undoCommand } from "./undo.ts";

function context(cwd: string, sessionId: string): CommandContext {
	return {
		cwd,
		sessionId,
		sessionPath: join(cwd, "session.jsonl"),
		model: "test-model",
		settings: {},
		toolNames: [],
		commands: [],
	};
}

describe("/undo hardened persistence path", () => {
	test("uses UndoLog for traversal-like session ids instead of writing a raw session path", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-command-boundary-"));
		try {
			const sessionId = "../../escape/session";
			const target = join(cwd, "target.txt");
			const log = createUndoLog(cwd, sessionId);
			log.record({ path: target, before: "before", after: "after", tool: "Write" });
			writeFileSync(target, "after", "utf8");

			const result = await undoCommand.execute(
				{ args: [], raw: "/undo" },
				context(cwd, sessionId),
			);
			expect(result.isError).not.toBe(true);
			expect(result.content).toContain("Undid [Write]");
			expect(await Bun.file(target).text()).toBe("before");
			expect(log.list()).toEqual([]);

			const files = readdirSync(join(cwd, ".svelka", "undo"));
			expect(files).toHaveLength(1);
			expect(files[0]).toMatch(/^session-[a-f0-9]{64}\.jsonl$/);
			expect(existsSync(join(cwd, "escape", "session.jsonl"))).toBe(false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("n-th undo re-chains through UndoLog instead of rewriting plain JSON entries", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "undo-command-nth-"));
		try {
			const sessionId = "session-nth-command";
			const log = createUndoLog(cwd, sessionId);
			for (let index = 0; index < 3; index++) {
				const target = join(cwd, `${index}.txt`);
				log.record({
					path: target,
					before: `before-${index}`,
					after: `after-${index}`,
					tool: "Write",
				});
				writeFileSync(target, `after-${index}`, "utf8");
			}

			const result = await undoCommand.execute(
				{ args: ["2"], raw: "/undo 2" },
				context(cwd, sessionId),
			);
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(join(cwd, "1.txt")).text()).toBe("before-1");
			expect(log.list().map((item) => item.seq)).toEqual([0, 1]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
