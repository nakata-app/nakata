import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, readSessionHistoryPage } from "./jsonl-store.ts";

const line = (content: string) => `${JSON.stringify({ type: "user", content, timestamp: 1 })}\n`;

describe("transcript index incremental resume after an unterminated trailing line", () => {
	test("does not double-count the previous trailing line once it gets a newline", () => {
		const root = mkdtempSync(join(tmpdir(), "nk-idx-"));
		const cwd = join(root, "p");
		const home = join(root, "h");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(home, { recursive: true });
		try {
			const handle = createSession(cwd, home);
			appendMessage(handle, { type: "user", content: "a" } as Parameters<typeof appendMessage>[1]);
			appendMessage(handle, { type: "user", content: "b" } as Parameters<typeof appendMessage>[1]);
			const path = (handle as unknown as { path: string }).path;
			// Strip the final newline so the last line is unterminated (the state a
			// mid-write reader can observe).
			const raw = readFileSync(path, "utf8");
			writeFileSync(path, raw.replace(/\n$/, ""));

			const before = readSessionHistoryPage(handle.id, cwd, home, 0);
			expect(before.startIndex).toBe(2);

			appendFileSync(path, `\n${line("c")}`);
			const after = readSessionHistoryPage(handle.id, cwd, home, 0);
			expect(after.startIndex).toBe(3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
