import { describe, expect, test } from "bun:test";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { buildActivityStream } from "./activity-model.ts";

function row(partial: Partial<TranscriptRow> & Pick<TranscriptRow, "id" | "kind">): TranscriptRow {
	return {
		revision: 0,
		content: "",
		status: "complete",
		collapsed: true,
		...partial,
	};
}

const thinking = (id: string, content = "public status") => row({ id, kind: "thinking", content, status: "live" });
const tool = (id: string, name: string, preview?: string, status: TranscriptRow["status"] = "complete") =>
	row({ id, kind: "tool", name, preview, status });

describe("buildActivityStream", () => {
	test("uzun gruplar kullanıcının açma tercihini sonraki araçlarda da korur", () => {
		const state = createTurnState({ maxRows: 30, maxLiveTextBytes: 1_024 });
		for (let i = 0; i < 7; i++) {
			state.apply({ type: "tool_start", id: `read-${i}`, name: "Read" });
			state.apply({ type: "tool_finish", id: `read-${i}`, content: "ok", isError: false });
		}
		const project = () => buildActivityStream(state.snapshot().rows, { toolCollapseExplicit: state.toolCollapseExplicit })[0]!;
		expect(project().collapsed).toBe(true);
		state.setCollapsed("tool", false);
		expect(project().collapsed).toBe(false);
		expect(project().collapsed).toBe(false);
		state.apply({ type: "tool_start", id: "read-7", name: "Read" });
		expect(project().collapsed).toBe(false);
		state.setCollapsed("tool", true);
		expect(project().collapsed).toBe(true);
		state.setCollapsed("tool", false);
		expect(project().collapsed).toBe(false);
	});

	test("same-phase public narration does not split inspection into permanent per-tool groups", () => {
		const result = buildActivityStream([
			row({ id: "a1", kind: "activity", content: "Ayarları okuyorum.", phase: "investigating" }),
			tool("c1", "Bash", "ls -la"),
			row({ id: "a2", kind: "activity", content: "Sağlayıcı kodunu inceliyorum.", phase: "investigating" }),
			tool("r1", "Read", "src/provider.ts"),
			row({ id: "a3", kind: "activity", content: "Çağrıları arıyorum.", phase: "investigating" }),
			tool("s1", "Grep", "provider.complete", "live"),
		]);
		const groups = result.filter((item) => item.kind === "tool" && item.activityPhase === "inspect");
		expect(groups).toHaveLength(1);
		expect(groups[0]?.group).toHaveLength(3);
		expect(groups[0]?.status).toBe("live");
	});

	test("same-phase narration updates one row instead of stacking paragraphs", () => {
		const result = buildActivityStream([
			row({ id: "a1", kind: "activity", content: "Önce ayarları okuyorum.", phase: "investigating", importance: "major" }),
			tool("c1", "Bash", "ls -la"),
			row({ id: "a2", kind: "activity", content: "Şimdi sağlayıcı kodunu inceliyorum.", phase: "investigating", importance: "major" }),
			tool("r1", "Read", "src/provider.ts"),
			row({ id: "a3", kind: "activity", content: "Kalan kaynaklar toplanıyor.", phase: "investigating", importance: "major" }),
		]);
		const narrations = result.filter((item) => item.kind === "activity");
		expect(narrations).toHaveLength(1);
		expect(narrations[0]?.content).toBe("Kalan kaynaklar toplanıyor.");
		expect(narrations[0]?.phase).toBe("investigating");
	});

	test("a real phase transition starts a new narration row", () => {
		const result = buildActivityStream([
			row({ id: "a1", kind: "activity", content: "Bakıyorum.", phase: "investigating", importance: "major" }),
			tool("r1", "Read", "src/a.ts"),
			row({ id: "a2", kind: "activity", content: "Şimdi düzenliyorum.", phase: "implementing", importance: "major" }),
			tool("e1", "Edit", "src/a.ts"),
		]);
		const narrations = result.filter((item) => item.kind === "activity");
		expect(narrations.map((item) => item.content)).toEqual(["Bakıyorum.", "Şimdi düzenliyorum."]);
	});

	test("repeated projections preserve source reasoning and do not duplicate its text", () => {
		const source = [thinking("t1", "ilk düşünce"), tool("r1", "Read"), thinking("t2", "ikinci düşünce")];
		const before = structuredClone(source);
		const first = structuredClone(buildActivityStream(source));
		const second = buildActivityStream(source);
		expect(source).toEqual(before);
		expect(second).toEqual(first);
	});

	test("standalone thinking does not enter the transcript", () => {
		const result = buildActivityStream([thinking("t1", "one"), thinking("t2", "two"), thinking("t3", "three")]);
		expect(result).toEqual([]);
	});

	test("thinking between tools preserves one inspection group", () => {
		const result = buildActivityStream([
			thinking("t1"),
			tool("r1", "Read", "src/a.ts"),
			thinking("t2"),
			tool("s1", "Grep", "wire.send"),
			tool("r2", "Read", "src/b.ts", "live"),
		]);
		expect(result.map((r) => r.kind)).toEqual(["tool"]);
		expect(result[0]?.activityPhase).toBe("inspect");
		expect(result[0]?.status).toBe("live");
		expect(result[0]?.group).toHaveLength(3);
	});

	test("inspection counters accumulate in one semantic item", () => {
		const result = buildActivityStream([
			tool("r1", "Read"),
			tool("r2", "Read"),
			tool("s1", "Grep"),
			tool("c1", "Bash", "git status"),
			tool("c2", "Bash", "rg TODO src", "live"),
		]);
		expect(result).toHaveLength(1);
		expect(result[0]?.group?.map((entry) => entry.name)).toEqual(["Read", "Read", "Grep", "Bash", "Bash"]);
	});

	test("inspection title varies by burst content, never by time", () => {
		const title = (rows: TranscriptRow[]) =>
			buildActivityStream(rows).find((r) => r.kind === "tool")?.activityTitle ?? "";
		expect(title([tool("r1", "Read", "a.ts"), tool("r2", "Read", "b.ts")])).toMatch(/^Read /);
		expect(title([tool("g1", "Grep", "pat"), tool("g2", "Glob", "*.ts")])).toMatch(/^Searched( |$)/);
		expect(title([tool("w1", "WebSearch", "q")])).toMatch(/^Researched( |$)/);
		expect(title([tool("b1", "Bash", "git status")])).toMatch(/^Checked( |$)/);
		expect(title([tool("r1", "Read", "a.ts"), tool("g1", "Grep", "pat")])).toMatch(/^Explored( |$)/);
		expect(title([tool("r1", "Read", "a.ts"), tool("b1", "Bash", "rg x")])).toMatch(/^Inspected( |$)/);
	});

	test("inspect to edit is a meaningful phase transition", () => {
		const result = buildActivityStream([
			tool("r1", "Read"),
			tool("r2", "Grep", "symbol", "live"),
			tool("e1", "Edit", "src/a.ts", "live"),
		]);
		expect(result.map((item) => item.activityPhase)).toEqual(["inspect", "edit"]);
		expect(result[0]?.status).toBe("complete");
		expect(result[1]?.status).toBe("live");
	});

	test("verification failure remains a prominent completed item before retry work", () => {
		const result = buildActivityStream([
			tool("v1", "Test", "resume tests", "error"),
			tool("e1", "Edit", "src/resume.ts", "live"),
		]);
		expect(result).toHaveLength(2);
		expect(result[0]?.status).toBe("error");
		expect(result[1]?.activityPhase).toBe("edit");
	});

	test("user and assistant messages remain first-class boundaries", () => {
		const result = buildActivityStream([
			row({ id: "u", kind: "user", content: "task" }),
			tool("r", "Read"),
			row({ id: "a", kind: "assistant", content: "done" }),
		]);
		expect(result.map((item) => item.kind)).toEqual(["user", "tool", "assistant"]);
	});

	test("expansion state survives updates because projected id and source fold are stable", () => {
		const source = tool("r1", "Read", "src/a.ts", "live");
		source.collapsed = false;
		const first = buildActivityStream([source])[0]!;
		const updated = buildActivityStream([source, tool("r2", "Read", "src/b.ts", "live")])[0]!;
		expect(updated.id).toBe(first.id);
		expect(updated.collapsed).toBe(false);
	});

	test("edit diffs are carried into the group so the UI can render them", () => {
		const edit = row({
			id: "e1",
			kind: "tool",
			name: "Edit",
			preview: "src/a.ts",
			status: "complete",
			diff: "-b\n+c",
		});
		const result = buildActivityStream([edit]);
		expect(result).toHaveLength(1);
		expect(result[0]?.activityPhase).toBe("edit");
		// A diff-bearing phase must open expanded: the change card is the point.
		expect(result[0]?.collapsed).toBe(false);
		expect(result[0]?.group?.[0]?.diff).toBe("-b\n+c");
	});

	test("non-edit phases keep the collapsed default", () => {
		const read = tool("r1", "Read", "src/a.ts");
		const result = buildActivityStream([read]);
		expect(result[0]?.collapsed).not.toBe(false);
	});

	test("long non-edit groups auto-collapse to their summary line", () => {
		// 7 members exceeds AUTO_COLLAPSE_GROUP_MEMBERS (6): the group must start
		// collapsed so a discovery-heavy turn does not flood the transcript.
		const long = buildActivityStream([
			tool("r1", "Read", "src/a.ts"),
			tool("r2", "Read", "src/b.ts"),
			tool("r3", "Grep", "foo"),
			tool("r4", "Grep", "bar"),
			tool("r5", "Bash", "git status"),
			tool("r6", "Bash", "ls"),
			tool("r7", "Read", "src/c.ts"),
		]);
		expect(long[0]?.group).toHaveLength(7);
		expect(long[0]?.collapsed).toBe(true);
	});

	test("short non-edit groups stay expanded by default", () => {
		// 6 members is at the threshold: still expanded (only >6 collapses).
		// Source rows mirror production (turn-state.ts) where tools default to
		// collapsed: false (open), so the group keeps that open default.
		const short = buildActivityStream([
			row({ id: "r1", kind: "tool", name: "Read", preview: "src/a.ts", collapsed: false }),
			row({ id: "r2", kind: "tool", name: "Read", preview: "src/b.ts", collapsed: false }),
			row({ id: "r3", kind: "tool", name: "Grep", preview: "foo", collapsed: false }),
			row({ id: "r4", kind: "tool", name: "Grep", preview: "bar", collapsed: false }),
			row({ id: "r5", kind: "tool", name: "Bash", preview: "git status", collapsed: false }),
			row({ id: "r6", kind: "tool", name: "Bash", preview: "ls", collapsed: false }),
		]);
		expect(short[0]?.group).toHaveLength(6);
		expect(short[0]?.collapsed).toBe(false);
	});

	test("long edit groups stay expanded so change cards remain visible", () => {
		// Diff-bearing members override auto-collapse: the change card is the point.
		const edits = Array.from({ length: 7 }, (_, i) =>
			row({ id: `e${i}`, kind: "tool", name: "Edit", preview: `src/f${i}.ts`, status: "complete", diff: "-a\n+b" }),
		);
		const result = buildActivityStream(edits);
		expect(result).toHaveLength(1);
		expect(result[0]?.collapsed).toBe(false);
	});

	test("TodoWrite stays standalone so its checklist survives the projection", () => {
		const todo = row({
			id: "tw1",
			kind: "tool",
			name: "TodoWrite",
			preview: "plan the fix",
			status: "complete",
			planItems: [
				{ text: "reproduce", status: "completed" },
				{ text: "fix", status: "in_progress" },
			],
		});
		const result = buildActivityStream([todo, tool("r1", "Read", "src/a.ts")]);
		// TodoWrite must NOT be folded into the following inspect group: it is a
		// bespoke checklist card, so it stays its own row with planItems intact.
		expect(result.map((r) => r.name)).toEqual(["TodoWrite", "@activity:inspect"]);
		expect(result[0]?.planItems).toHaveLength(2);
		expect(result[0]?.group).toBeUndefined();
	});

	test("activityTitle humanises raw or truncated JSON previews instead of leaking braces", () => {
		const truncated =
			'{"summary":"Objective: belirsiz — kullanıcı \\"bugün bana ne\\" dedi, tam istek netleş';
		const result = buildActivityStream([tool("ws1", "UpdateWorkState", truncated)]);
		expect(result[0]?.activityTitle).toContain("Ran Objective: belirsiz");
		expect(result[0]?.activityTitle).not.toContain('{"summary"');
		const empty = buildActivityStream([tool("ws2", "UpdateWorkState", "{}")]);
		expect(empty[0]?.activityTitle).toBe("Ran");
	});

	test("repeated BashOutput calls preserve shared bash_id in activityTitle and extract status summaries", () => {
		const stream = buildActivityStream([
			row({
				id: "w1",
				kind: "tool",
				name: "BashOutput",
				preview: "bg_0007",
				status: "complete",
				durationMs: 120,
				content: "Status: running\ncursor: 0:0\n(no new output)",
			}),
			row({
				id: "w2",
				kind: "tool",
				name: "BashOutput",
				preview: "bg_0007",
				status: "complete",
				durationMs: 450,
				content: "Status: exited (code 0)\ncursor: 24:0\n--- stdout (since 0) ---\ndone",
			}),
		]);
		expect(stream).toHaveLength(1);
		expect(stream[0]?.activityPhase).toBe("wait");
		expect(stream[0]?.activityTitle).toBe("Waited bg_0007");
		expect(stream[0]?.group?.map((g) => g.summary)).toEqual(["running", "exit 0"]);
		expect(stream[0]?.group?.map((g) => g.durationMs)).toEqual([120, 450]);
	});

	test("grouped Bash rows capture bounded output and bg/exit summaries", () => {
		const stream = buildActivityStream([
			row({
				id: "b1",
				kind: "tool",
				name: "Bash",
				preview: "bun test",
				status: "error",
				durationMs: 900,
				content: "Exit code 1\nFAIL line",
			}),
			row({
				id: "b2",
				kind: "tool",
				name: "Bash",
				preview: "node dev.js",
				status: "complete",
				durationMs: 80,
				content: "Started background process bg_0007\nUse BashOutput",
			}),
		]);
		expect(stream).toHaveLength(2);
		expect(stream[0]?.group?.[0]?.summary).toBe("exit 1");
		expect(stream[0]?.group?.[0]?.output).toContain("FAIL line");
		expect(stream[1]?.group?.[0]?.summary).toBe("bg bg_0007");
	});

	test("Bash groups stay collapsed while live or completed (no snap-fold blink) and open on error or explicit expand", () => {
		const live = buildActivityStream([
			row({ id: "b1", kind: "tool", name: "Bash", preview: "bun test", status: "live", collapsed: false }),
		]);
		expect(live[0]?.collapsed).toBe(true);

		const err = buildActivityStream([
			row({ id: "b2", kind: "tool", name: "Bash", preview: "bun test", status: "error", collapsed: false }),
		]);
		expect(err[0]?.collapsed).toBe(false);

		const doneAuto = buildActivityStream([
			row({ id: "b3", kind: "tool", name: "Bash", preview: "bun test", status: "complete", collapsed: false }),
		]);
		expect(doneAuto[0]?.collapsed).toBe(true);

		const doneExpanded = buildActivityStream(
			[row({ id: "b4", kind: "tool", name: "Bash", preview: "bun test", status: "complete", collapsed: false })],
			{ toolCollapseExplicit: true },
		);
		expect(doneExpanded[0]?.collapsed).toBe(false);
	});

	test("BashOutput wait groups auto-collapse by default unless errored or explicitly expanded", () => {
		const singleRunning = buildActivityStream([
			row({
				id: "w1",
				kind: "tool",
				name: "BashOutput",
				preview: "bg_0000",
				status: "complete",
				collapsed: false,
				content: "Status: running\ncursor: 0:0",
			}),
		]);
		expect(singleRunning[0]?.activityPhase).toBe("wait");
		expect(singleRunning[0]?.collapsed).toBe(true);

		const waitErr = buildActivityStream([
			row({
				id: "w2",
				kind: "tool",
				name: "BashOutput",
				preview: "bg_0000",
				status: "error",
				collapsed: false,
				content: "Status: exited (code 1)",
			}),
		]);
		expect(waitErr[0]?.collapsed).toBe(false);

		const waitExplicit = buildActivityStream(
			[
				row({
					id: "w3",
					kind: "tool",
					name: "BashOutput",
					preview: "bg_0000",
					status: "complete",
					collapsed: false,
					content: "Status: running",
				}),
			],
			{ toolCollapseExplicit: true },
		);
		expect(waitExplicit[0]?.collapsed).toBe(false);
	});
});

describe("bg poll wait groups", () => {
	test("stay 'Waiting' between polls while the bg process still reports running (no Waited flicker)", () => {
		const state = createTurnState({ maxRows: 30, maxLiveTextBytes: 1_024 });
		state.apply({ type: "tool_start", id: "poll-1", name: "BashOutput", preview: "bg_0001" });
		state.apply({
			type: "tool_finish",
			id: "poll-1",
			content: "Status: running\n(still running in background for 42s)",
			isError: false,
		});
		// Between polls: no live member, but the last poll result says the
		// process is still running. The group must stay live ("Waiting"),
		// not flip to "Waited" until the process actually exits.
		const group = buildActivityStream(state.snapshot().rows, { toolCollapseExplicit: state.toolCollapseExplicit }).find(
			(r) => r.name === "@activity:wait",
		)!;
		expect(group.status).toBe("live");
		expect(group.activityTitle).toContain("Waiting");
		expect(group.activityTitle).not.toContain("Waited");
	});

	test("flip to 'Waited' once the last poll reports the process exited", () => {
		const state = createTurnState({ maxRows: 30, maxLiveTextBytes: 1_024 });
		state.apply({ type: "tool_start", id: "poll-1", name: "BashOutput", preview: "bg_0001" });
		state.apply({
			type: "tool_finish",
			id: "poll-1",
			content: "Status: exited (code 0)\n--- stdout ---\nok",
			isError: false,
		});
		const group = buildActivityStream(state.snapshot().rows, { toolCollapseExplicit: state.toolCollapseExplicit }).find(
			(r) => r.name === "@activity:wait",
		)!;
		expect(group.status).toBe("complete");
		expect(group.activityTitle).toContain("Waited");
	});

	test("incremental cache hits on identical prefix and updates when tail or fold mutates", () => {
		const rows = [
			row({ id: "u1", kind: "user", content: "inspect" }),
			row({ id: "t1", kind: "tool", name: "Read", preview: "a.ts", content: "ok" }),
			row({ id: "t2", kind: "tool", name: "Read", preview: "b.ts", content: "ok" }),
			row({ id: "a0", kind: "assistant", content: "done reading", status: "complete", revision: 1 }),
			row({ id: "a1", kind: "assistant", content: "initial", status: "live", revision: 1 }),
		];
		const first = buildActivityStream(rows, { includeThinking: true });
		const second = buildActivityStream(rows, { includeThinking: true });
		expect(second).toBe(first);

		// Append/update live tail -> settled prefix object is preserved
		const updatedRows = [
			rows[0]!,
			rows[1]!,
			rows[2]!,
			rows[3]!,
			row({ id: "a1", kind: "assistant", content: "updated", status: "complete", revision: 2 }),
		];
		const third = buildActivityStream(updatedRows, { includeThinking: true });
		expect(third[1]).toBe(first[1]);
		expect(third[3]!.content).toBe("updated");

		// In-place fold toggle invalidates cleanly
		rows[1]!.collapsed = false;
		const fourth = buildActivityStream(rows, { includeThinking: true });
		expect(fourth[1]!.collapsed).toBe(false);
	});
});
