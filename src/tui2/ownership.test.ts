import { describe, expect, test } from "bun:test";
import {
	classifyOwnership,
	labelFromHunkContext,
	parseGitDiffHunks,
	type RawHunk,
	rangesOverlap,
} from "./ownership.ts";

describe("git-diff hunk parsing", () => {
	test("parses -U0 headers with counts and symbol labels", () => {
		const diff = [
			"diff --git a/x.ts b/x.ts",
			"@@ -868,0 +869,92 @@ function mcpDisplayName(name: string): string | null {",
			"@@ -1175,40 +1442,3 @@ export function renderTranscriptRow(",
		].join("\n");
		const hunks = parseGitDiffHunks(diff);
		expect(hunks).toHaveLength(2);
		expect(hunks[0]).toMatchObject({
			startLine: 869,
			additions: 92,
			deletions: 0,
			label: "mcpDisplayName",
		});
		expect(hunks[1]).toMatchObject({
			startLine: 1442,
			additions: 3,
			deletions: 40,
			label: "renderTranscriptRow",
		});
	});

	test("handles single-line and pure-deletion header shapes", () => {
		const hunks = parseGitDiffHunks(
			"@@ -1232 +1455 @@ export function foo(\n@@ -1234 +1456,0 @@ const bar =",
		);
		expect(hunks[0]).toMatchObject({ startLine: 1455, additions: 1, deletions: 1 });
		// newCount 0 (pure deletion): anchors at the removal point, endLine == start.
		expect(hunks[1]).toMatchObject({ startLine: 1456, endLine: 1456, additions: 0 });
	});

	test("labelFromHunkContext prefers a declared name, falls back to context", () => {
		expect(labelFromHunkContext("export function renderX(a: number) {")).toBe("renderX");
		expect(labelFromHunkContext("interface SessionPickerRow {")).toBe("SessionPickerRow");
		expect(labelFromHunkContext("const EDIT_TOOLS = new Set([")).toBe("EDIT_TOOLS");
		expect(labelFromHunkContext("  someHandler(evt) {")).toBe("someHandler");
		expect(labelFromHunkContext("")).toBeUndefined();
	});
});

describe("ownership classification (real evidence, never guessed)", () => {
	const h = (startLine: number, label?: string): RawHunk => ({
		startLine,
		endLine: startLine,
		additions: 1,
		deletions: 0,
		label,
	});

	test("1. file with only current-agent hunks → all MINE", () => {
		const s = classifyOwnership("x.ts", [h(10, "a"), h(20, "b")], { state: "mine" });
		expect(s.mine).toHaveLength(2);
		expect(s.peers).toHaveLength(0);
		expect(s.unknown).toHaveLength(0);
		expect(s.mine[0]!.owner).toBe("mine");
	});

	test("2. file with only peer hunks → all PEER with identity", () => {
		const s = classifyOwnership("x.ts", [h(10, "a")], {
			state: "peer",
			holder: "tui-ui",
		});
		expect(s.peers).toHaveLength(1);
		expect(s.peers[0]!.owner).toBe("peer");
		expect(s.peers[0]!.peerId).toBe("tui-ui");
	});

	test("3. lock=mine attributes local hunks to me; peer lock attributes to peer", () => {
		// (Attribution is lock-driven; a single file's uncommitted hunks belong to
		//  whoever holds the file lock — MINE and PEER are distinguished by holder.)
		const mineSide = classifyOwnership("x.ts", [h(10, "renderSessionPicker")], {
			state: "mine",
		});
		const peerSide = classifyOwnership("y.ts", [h(20, "renderTranscriptRow")], {
			state: "peer",
			holder: "tui-ui",
		});
		expect(mineSide.mine[0]!.label).toBe("renderSessionPicker");
		expect(peerSide.peers[0]!.label).toBe("renderTranscriptRow");
	});

	test("4. non-overlapping peer hunks do NOT become a conflict", () => {
		const s = classifyOwnership(
			"x.ts",
			[
				{ startLine: 100, endLine: 120, additions: 5, deletions: 0, label: "renderTranscriptRow" },
			],
			{ state: "peer", holder: "tui-ui" },
			{ startLine: 800, endLine: 820 }, // my target is elsewhere
		);
		expect(s.peers).toHaveLength(1);
		expect(s.targetConflict).toBeUndefined();
	});

	test("5. target region overlapping a peer hunk IS a conflict", () => {
		const s = classifyOwnership(
			"x.ts",
			[
				{ startLine: 100, endLine: 200, additions: 5, deletions: 0, label: "renderTranscriptRow" },
			],
			{ state: "peer", holder: "tui-ui" },
			{ startLine: 150, endLine: 160 },
		);
		expect(s.targetConflict).toBeDefined();
		expect(s.targetConflict!.label).toBe("renderTranscriptRow");
		expect(s.targetConflict!.peerId).toBe("tui-ui");
	});

	test("6. no lock signal → UNKNOWN, never fabricated MINE/PEER", () => {
		const s = classifyOwnership("x.ts", [h(10), h(20)], { state: "free" });
		expect(s.mine).toHaveLength(0);
		expect(s.peers).toHaveLength(0);
		expect(s.unknown).toHaveLength(2);
		expect(s.unknown[0]!.owner).toBe("unknown");
		expect(s.unknown[0]!.peerId).toBeUndefined();
	});

	test("7. peer identity is carried onto each peer hunk when known", () => {
		const s = classifyOwnership("x.ts", [h(10), h(20)], {
			state: "peer",
			holder: "hermes-10754",
		});
		expect(s.peers.every((p) => p.peerId === "hermes-10754")).toBe(true);
	});

	test("rangesOverlap is inclusive and symmetric", () => {
		expect(rangesOverlap(1, 5, 5, 9)).toBe(true);
		expect(rangesOverlap(1, 4, 5, 9)).toBe(false);
		expect(rangesOverlap(5, 9, 1, 5)).toBe(true);
	});
});
