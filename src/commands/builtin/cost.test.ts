import { describe, test, expect } from "bun:test";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cacheBreakSummary,
	formatBaselineSaving,
	formatModelBreakdown,
} from "./cost";

const NOW = Date.parse("2026-07-24T09:00:00Z");

function ledger(lines: unknown[]): string {
	const p = join(mkdtempSync(join(tmpdir(), "svelka-ledger-")), "l.jsonl");
	writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return p;
}

describe("formatBaselineSaving", () => {
	test("reports baseline cost and savings percentage for cheaper routes", () => {
		// 50,000 in + 10,000 out on DeepSeek V4.1 Flash (~$0.027) vs Sonnet 5 ($3/$15 -> $0.30)
		const out = formatBaselineSaving(0.027, 50_000, 10_000);
		expect(out).toBe("  vs Sonnet 5: $0.30 (saved $0.27, 91%)");
	});

	test("returns null when tokens are zero or actual cost meets/exceeds baseline", () => {
		expect(formatBaselineSaving(0, 0, 0)).toBeNull();
		expect(formatBaselineSaving(0.5, 50_000, 10_000)).toBeNull();
	});
});

describe("formatModelBreakdown", () => {
	test("sorts models by token volume descending and formats compactly", () => {
		const out = formatModelBreakdown({
			"gpt-5.6-luna": { turns: 4, tokens: 12_400 },
			"deepseek-v4.1-flash": { turns: 8, tokens: 48_900 },
		});
		expect(out).toBe(
			"  models:      deepseek-v4.1-flash (8t, 48.9K) · gpt-5.6-luna (4t, 12.4K)",
		);
	});

	test("returns null when empty or undefined", () => {
		expect(formatModelBreakdown(undefined)).toBeNull();
		expect(formatModelBreakdown({})).toBeNull();
	});
});

describe("cacheBreakSummary", () => {
	test("missing ledger file reports nothing", () => {
		expect(cacheBreakSummary(NOW, "/nonexistent/ledger.jsonl")).toBeNull();
	});

	test("entries older than 24h are ignored", () => {
		const p = ledger([
			{ ts: "2026-07-20T09:00:00Z", droppedTokens: 9000, reason: "old" },
		]);
		expect(cacheBreakSummary(NOW, p)).toBeNull();
	});

	test("recent entries are counted with dropped tokens and last cause", () => {
		const p = ledger([
			{ ts: "2026-07-24T07:00:00Z", droppedTokens: 10_000, reason: "tools changed (+WebFetch)" },
			{ ts: "2026-07-24T08:00:00Z", droppedTokens: 5_000, reason: "system prompt changed (+20 chars)" },
		]);
		const out = cacheBreakSummary(NOW, p);
		expect(out).toContain("2 in last 24h");
		expect(out).toContain("15,000");
		expect(out).toContain("system prompt changed (+20 chars)");
	});

	test("a corrupt line is skipped, the rest still count", () => {
		const raw = join(mkdtempSync(join(tmpdir(), "svelka-ledger-")), "l.jsonl");
		writeFileSync(
			raw,
			'{"ts":"2026-07-24T08:30:00Z","droppedTokens":3000,"reason":"ok"}\nnot-json\n',
		);
		const out = cacheBreakSummary(NOW, raw);
		expect(out).toContain("1 in last 24h");
	});

	test("handles >64KB multi-chunk UTF-8 boundaries, empty file, and clock-skew tolerance", () => {
		const dir = mkdtempSync(join(tmpdir(), "svelka-ledger-tail-"));
		const emptyPath = join(dir, "empty.jsonl");
		writeFileSync(emptyPath, "");
		expect(cacheBreakSummary(NOW, emptyPath)).toBeNull();

		// Build a >140KB ledger: old entries at start, then a 24h-2m skewed entry, then recent UTF-8 entries
		const bigPath = join(dir, "big.jsonl");
		const oldLine = `${JSON.stringify({ ts: "2026-07-20T09:00:00Z", droppedTokens: 9999, reason: "very old" })}\n`;
		const oldBlock = oldLine.repeat(1200); // > 90 KB
		const dayAgoMinus2m = new Date(NOW - (24 * 60 + 2) * 60 * 1000).toISOString();
		const dayAgoPlus1m = new Date(NOW - (24 * 60 - 1) * 60 * 1000).toISOString();
		// Pad reason with multi-byte UTF-8 chars ("ğ", "🚀") so a chunk boundary splits inside UTF-8
		const utf8Pad = "ğüşıöç🚀".repeat(500);
		const lines = [
			oldBlock,
			`${JSON.stringify({ ts: dayAgoPlus1m, droppedTokens: 1200, reason: `before-skew-${utf8Pad}` })}\n`,
			`${JSON.stringify({ ts: dayAgoMinus2m, droppedTokens: 5000, reason: "skewed-out" })}\n`,
			"corrupt-json-line\n",
			`${JSON.stringify({ ts: "2026-07-24T08:50:00Z", droppedTokens: 800, reason: "son neden: Türkçe 🚀" })}\n`,
		].join("");
		writeFileSync(bigPath, lines);

		const out = cacheBreakSummary(NOW, bigPath);
		expect(out).toContain("2 in last 24h");
		expect(out).toContain("2,000");
		expect(out).toContain("son neden: Türkçe 🚀");
	});
});
