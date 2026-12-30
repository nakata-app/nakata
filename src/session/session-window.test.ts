import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	readSession,
	readSessionHistoryPage,
	readSessionWindow,
	readSessionWindowAsync,
	rewriteSession,
} from "./store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-session-window-"));
const cwd = "/workspace/session-window";
const session = createSession(cwd, home);
appendMessage(session, { type: "user", content: "one" });
appendMessage(session, { type: "assistant", content: "two" });
appendMessage(session, { type: "user", content: "three" });

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("session tail windows", () => {
	it("distinguishes an exact-size session from a truncated one", () => {
		const empty = readSessionWindow(session.id, cwd, home, 0);
		expect(empty.truncated).toBe(true);
		expect(empty.messages).toEqual([]);

		const exact = readSessionWindow(session.id, cwd, home, 3);
		expect(exact.truncated).toBe(false);
		expect(exact.messages.map((message) => message.content)).toEqual([
			"one",
			"two",
			"three",
		]);

		const capped = readSessionWindow(session.id, cwd, home, 2);
		expect(capped.truncated).toBe(true);
		expect(capped.messages.map((message) => message.content)).toEqual([
			"two",
			"three",
		]);
	});

	it("provides the same truncation signal asynchronously", async () => {
		const capped = await readSessionWindowAsync(session.id, cwd, home, 2);
		expect(capped.truncated).toBe(true);
		expect(capped.messages.map((message) => message.content)).toEqual([
			"two",
			"three",
		]);
	});

	it("expands explicitly toward older messages without duplicates", () => {
		const initial = readSessionHistoryPage(session.id, cwd, home, 2);
		const older = readSessionHistoryPage(
			session.id,
			cwd,
			home,
			2,
			initial.startIndex,
		);
		const oldest = readSessionHistoryPage(
			session.id,
			cwd,
			home,
			2,
			older.startIndex,
		);

		expect(initial.messages.map((message) => message.content)).toEqual(["two", "three"]);
		expect(initial.hasOlder).toBe(true);
		expect(older.messages.map((message) => message.content)).toEqual(["one"]);
		expect(older.hasOlder).toBe(false);
		expect(oldest.messages).toEqual([]);
		expect(oldest.hasOlder).toBe(false);
	});

	it("pages large transcripts with sparse checkpoints, incremental appends, and corrupt/symlinked sidecars", () => {
		const big = createSession(cwd, home);
		const pad = "p".repeat(1200);
		const lines: string[] = [];
		const total = 300;
		for (let i = 0; i < total; i++) {
			lines.push(JSON.stringify({
				type: i % 2 === 0 ? "user" : "assistant",
				content: `msg-${i} ${pad}`,
				timestamp: new Date(1700000000000 + i * 1000).toISOString(),
			}));
			if (i === 100) lines.push(""); // blank line
		}
		// Add a trailing partial/corrupt line without newline, then a newline + final valid line? No, trailing partial line at EOF.
		writeFileSync(big.path, `${lines.join("\n")}\n{"type":"partial"`);

		// Walk every page backwards from Infinity to 0 and verify exact index & zero duplicates
		const collected: string[] = [];
		let before = Number.POSITIVE_INFINITY;
		let guard = 0;
		while (guard++ < 30) {
			const page = readSessionHistoryPage(big.id, cwd, home, 25, before);
			const contents = page.messages.map((m) => String(m.content).split(" ")[0]!);
			collected.unshift(...contents);
			if (!page.hasOlder) {
				expect(page.startIndex).toBe(0);
				break;
			}
			expect(page.startIndex).toBeGreaterThan(0);
			before = page.startIndex;
		}
		expect(collected).toEqual(Array.from({ length: total }, (_, i) => `msg-${i}`));

		// Symlinked .idx sidecar must be refused and corrupt .idx recovered cleanly
		const decoy = join(home, "decoy.idx");
		writeFileSync(decoy, JSON.stringify({ v: 1, stride: 64, ino: 1, size: 1, mtimeMs: 1, total: 999999, checkpoints: [0], lastCompleteOffset: 1 }));
		rmSync(`${big.path}.idx`, { force: true });
		symlinkSync(decoy, `${big.path}.idx`);
		const afterSymlink = readSessionHistoryPage(big.id, cwd, home, 10);
		expect(afterSymlink.startIndex).toBe(total - 10);
		expect(String(afterSymlink.messages[0]?.content)).toStartWith(`msg-${total - 10} `);

		// Corrupt .idx sidecar must fail closed and rebuild
		rmSync(`${big.path}.idx`, { force: true });
		writeFileSync(`${big.path}.idx`, "{corrupt");
		const afterCorrupt = readSessionHistoryPage(big.id, cwd, home, 10, total - 10);
		expect(afterCorrupt.startIndex).toBe(total - 20);
		expect(String(afterCorrupt.messages.at(-1)?.content)).toStartWith(`msg-${total - 11} `);

		// Fix trailing partial line and append a new message -> incremental update
		writeFileSync(big.path, `${lines.join("\n")}\n`);
		appendMessage(big, { type: "user", content: "msg-appended" });
		const afterAppend = readSessionHistoryPage(big.id, cwd, home, 5);
		expect(afterAppend.startIndex).toBe(total + 1 - 5);
		expect(afterAppend.messages.at(-1)?.content).toBe("msg-appended");

		// Rewrite to smaller transcript -> cache/sidecar invalidates cleanly
		rewriteSession(big, [{ type: "user", content: "compacted-only" }]);
		const compacted = readSessionHistoryPage(big.id, cwd, home, 10);
		expect(compacted.startIndex).toBe(0);
		expect(compacted.hasOlder).toBe(false);
		expect(readSession(big.id, cwd, home).map((m) => m.content)).toEqual(["compacted-only"]);
		expect(compacted.messages.map((m) => m.content)).toEqual(["compacted-only"]);
	});

	it("matches readSession exactly even when a >1MB transcript has malformed JSON containing type and timestamp", () => {
		const adv = createSession(cwd, home);
		const pad = "z".repeat(4096);
		const rows: string[] = [];
		for (let i = 0; i < 300; i++) {
			if (i === 120 || i === 240) {
				// Adversarial malformed JSON that passes naive substring checks
				rows.push(`{"type":"user","timestamp":"2026-01-01T00:00:00.000Z","broken": ${pad}`);
				rows.push(`{"type":"user","timestamp":"2026-01-01T00:00:00.000Z", broken}`);
			}
			rows.push(
				JSON.stringify({
					type: i % 2 === 0 ? "user" : "assistant",
					content: `ok-${i} ${pad}`,
					timestamp: new Date(1700000000000 + i * 1000).toISOString(),
				}),
			);
		}
		writeFileSync(adv.path, `${rows.join("\n")}\n`);
		const all = readSession(adv.id, cwd, home);
		expect(all).toHaveLength(300);

		const tail = readSessionHistoryPage(adv.id, cwd, home, 20);
		expect(tail.startIndex).toBe(280);
		expect(tail.hasOlder).toBe(true);
		expect(tail.messages.map((m) => m.content)).toEqual(all.slice(280).map((m) => m.content));

		const mid = readSessionHistoryPage(adv.id, cwd, home, 20, 140);
		expect(mid.startIndex).toBe(120);
		expect(mid.messages.map((m) => m.content)).toEqual(all.slice(120, 140).map((m) => m.content));
	});
});
