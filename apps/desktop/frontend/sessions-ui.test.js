import { describe, expect, test } from "bun:test";
import { groupSessions, groupSignatureSessions, parseTranscript, readableTitle, visibleUserText, relativeTime } from "./sessions-ui.js";

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;

const sess = (id, mtimeMs, firstUserLine) => ({
	id,
	mtimeMs,
	firstUserLine: firstUserLine ?? `line ${id}`,
});

describe("groupSessions", () => {
	test("buckets by local calendar day", () => {
		const groups = groupSessions(
			[
				sess("now", NOW - 60_000),
				sess("yday", NOW - DAY - 60_000),
				sess("week", NOW - 3 * DAY),
				sess("old", NOW - 40 * DAY),
			],
			{ now: NOW },
		);
		expect(groups.today.map((s) => s.id)).toEqual(["now"]);
		expect(groups.yesterday.map((s) => s.id)).toEqual(["yday"]);
		expect(groups.week.map((s) => s.id)).toEqual(["week"]);
		expect(groups.older.map((s) => s.id)).toEqual(["old"]);
		expect(groups.pinned).toEqual([]);
	});

	test("pinned ids move to the pinned bucket", () => {
		const groups = groupSessions(
			[sess("a", NOW - 60_000), sess("b", NOW - 40 * DAY)],
			{ now: NOW, pinned: ["b"] },
		);
		expect(groups.pinned.map((s) => s.id)).toEqual(["b"]);
		expect(groups.older.map((s) => s.id)).toEqual([]);
		expect(groups.today.map((s) => s.id)).toEqual(["a"]);
	});

	test("search filter narrows every bucket", () => {
		const groups = groupSessions(
			[sess("a", NOW - 60_000, "fix the bug"), sess("b", NOW - 60_000, "other")],
			{ now: NOW, filter: "bug" },
		);
		expect(groups.today.map((s) => s.id)).toEqual(["a"]);
	});

	test("preserves input order within a bucket", () => {
		const groups = groupSessions(
			[sess("first", NOW - 60_000), sess("second", NOW - 30_000)],
			{ now: NOW },
		);
		expect(groups.today.map((s) => s.id)).toEqual(["first", "second"]);
	});
});

describe("groupSignatureSessions", () => {
	test("shows the selected persisted session once above its date and pinned peers", () => {
		const groups = groupSignatureSessions(
			[sess("a", NOW - 60_000), sess("b", NOW - 60_000), sess("c", NOW - 40 * DAY)],
			{ now: NOW, pinned: ["a", "c"], activeId: "a" },
		);
		expect(groups.active.map((session) => session.id)).toEqual(["a"]);
		expect(groups.pinned.map((session) => session.id)).toEqual(["c"]);
		expect(groups.today.map((session) => session.id)).toEqual(["b"]);
		expect(Object.values(groups).flat().filter((session) => session.id === "a")).toHaveLength(1);
	});

	test("does not invent an active row when the selection is absent or filtered out", () => {
		const sessions = [sess("a", NOW - 60_000, "fix sidebar")];
		expect(groupSignatureSessions([{ mtimeMs: NOW - 60_000 }], { now: NOW }).active).toEqual([]);
		expect(groupSignatureSessions(sessions, { now: NOW, activeId: "missing" }).active).toEqual([]);
		const filtered = groupSignatureSessions(sessions, { now: NOW, activeId: "a", filter: "unmatched" });
		expect(filtered.active).toEqual([]);
		expect(filtered.today).toEqual([]);
	});
});

describe("relativeTime", () => {
	test("formats minute/hour/day ages", () => {
		expect(relativeTime(NOW - 5_000, NOW)).toBe("just now");
		expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5m ago");
		expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
		expect(relativeTime(NOW - 2 * DAY, NOW)).toBe("2d ago");
	});
	test("falls back to a date for old sessions", () => {
		const out = relativeTime(NOW - 40 * DAY, NOW);
		expect(out).not.toMatch(/ago$/);
		expect(out).not.toBe("—");
	});
	test("handles missing timestamps", () => {
		expect(relativeTime(0)).toBe("—");
	});
});

describe("parseTranscript", () => {
	test("withTools emits tool calls and id-linked results for chain rebuild", () => {
		const text = [
			{ type: "user", content: "go" },
			{ type: "assistant", content: "", toolCalls: [{ id: "c1", name: "Bash", input: { command: "ls" } }] },
			{ type: "tool_result", toolCallId: "c1", toolName: "Bash", content: "a.txt", isError: false },
			{ type: "assistant", content: "done" },
		].map((l) => JSON.stringify(l)).join("\n");
		const entries = parseTranscript(text, { withTools: true });
		expect(entries.map((e) => e.role)).toEqual(["user", "tool_call", "tool_result", "assistant"]);
		expect(entries[1]).toMatchObject({ id: "c1", name: "Bash", input: { command: "ls" } });
		expect(entries[2]).toMatchObject({ id: "c1", name: "Bash", result: "a.txt", isError: false });
		// default shape is unchanged for the sidebar preview
		expect(parseTranscript(text).map((e) => e.role)).toEqual(["user", "tool_result", "assistant"]);
	});

	const line = (obj) => JSON.stringify(obj);
	test("extracts user and assistant content", () => {
		const text = [
			line({ type: "user", content: "hello" }),
			line({ type: "assistant", content: "hi there" }),
		].join("\n");
		const entries = parseTranscript(text);
		expect(entries).toEqual([
			{ role: "user", text: "hello" },
			{ role: "assistant", text: "hi there" },
		]);
	});
	test("prefixes tool results with the tool name", () => {
		const entries = parseTranscript(
			line({ type: "tool_result", toolName: "Edit", content: "updated" }),
		);
		expect(entries[0].text).toBe("[Edit] updated");
	});
	test("keeps unparseable lines as plain entries", () => {
		const entries = parseTranscript("not json\n");
		expect(entries).toEqual([{ role: "line", text: "not json" }]);
	});
	test("skips empty content", () => {
		const entries = parseTranscript(line({ type: "system", content: "" }));
		expect(entries).toEqual([]);
	});
});

test("model-only context appended to a stored user turn is not shown", () => {
	const line = JSON.stringify({
		type: "user",
		content: "bunlar ne ya\n\n[compiled task context]\nCURRENT USER REQUEST\nx\n\n[dispatch hint] Call SwarmStart",
	});
	expect(parseTranscript(line)).toEqual([{ role: "user", text: "bunlar ne ya" }]);
	expect(visibleUserText("hi\n\n[dispatch hint] go")).toBe("hi");
	expect(visibleUserText("plain")).toBe("plain");
});

describe("readableTitle", () => {
	test("shows paths by their file name and keeps the rest", () => {
		expect(readableTitle('/Users/macmini/.nk-livetest/notlar.md dosyasında "muz" satırını değiştir')).toBe('notlar.md dosyasında "muz" satırını değiştir');
		expect(readableTitle("fix ~/Projects/app/src/main.ts and tests")).toBe("fix main.ts and tests");
		expect(readableTitle("Selam")).toBe("Selam");
		expect(readableTitle("a/b is not a path, 1/2 neither")).toBe("a/b is not a path, 1/2 neither");
	});
});
