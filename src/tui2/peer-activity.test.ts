import { expect, test } from "bun:test";
import { createTurnState } from "../interactive-core/turn-state.ts";
import type { PeerActivityEvent } from "../peer-activity/bus.ts";
import { buildActivityStream } from "./activity-model.ts";
import { peerActivityToTurnEvents } from "./peer-activity.ts";
import { getTheme } from "./shared/theme.ts";
import { renderTimelineToolRow } from "./view.ts";

const theme = getTheme("graphite");
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function event<T extends PeerActivityEvent>(value: T): T {
	return value;
}

test("external peer tools stay as standalone normal TUI tool rows", () => {
	const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
	const start = event({
		v: 1,
		seq: 3,
		sessionId: "11111111-1111-4111-8111-111111111111",
		pid: 42,
		createdAt: Date.now(),
		type: "tool_start",
		actor: "ChatGPT Peer A",
		callId: "c1",
		name: "Read",
		preview: "src/agent/query.ts",
	});
	const finish = event({
		v: 1,
		seq: 4,
		sessionId: start.sessionId,
		pid: 42,
		createdAt: Date.now() + 1,
		type: "tool_finish",
		actor: "ChatGPT Peer A",
		callId: "c1",
		content: "line one\nline two",
		isError: false,
	});

	for (const item of peerActivityToTurnEvents(start)) state.apply(item);
	for (const item of peerActivityToTurnEvents(finish)) state.apply(item);

	const stream = buildActivityStream(state.snapshot().rows);
	expect(stream).toHaveLength(1);
	expect(stream[0]).toMatchObject({
		kind: "tool",
		actor: "ChatGPT Peer A",
		name: "Read",
		preview: "src/agent/query.ts",
		status: "complete",
		activityPhase: "inspect",
	});
	expect(stream[0]?.group).toBeUndefined();

	const rendered = strip(renderTimelineToolRow(stream[0]!, 120, theme).join("\n"));
	expect(rendered).toContain("ChatGPT Peer A · Read src/agent/query.ts");
	expect(rendered).toContain("line one");
	expect(rendered).toContain("line two");
});

test("live peer Bash output appears before the tool finishes", () => {
	const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
	state.apply({
		type: "tool_start",
		id: "peer-live",
		name: "Bash",
		actor: "ChatGPT Peer A",
		preview: "printf live-peer-output",
	});
	state.apply({
		type: "tool_output",
		id: "peer-live",
		chunk: "live-peer-output",
	});

	const stream = buildActivityStream(state.snapshot().rows);
	expect(stream).toHaveLength(1);
	expect(stream[0]?.status).toBe("live");
	const rendered = strip(renderTimelineToolRow(stream[0]!, 120, theme).join("\n"));
	expect(rendered).toContain("ChatGPT Peer A · Run printf live-peer-output");
	expect(rendered).toContain("live-peer-output");
});

test("different external peers remain separate standalone rows", () => {
	const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
	state.apply({
		type: "tool_start",
		id: "peer-a",
		name: "Read",
		actor: "ChatGPT Peer A",
		preview: "a.ts",
	});
	state.apply({ type: "tool_finish", id: "peer-a", content: "A", isError: false });
	state.apply({
		type: "tool_start",
		id: "peer-b",
		name: "Read",
		actor: "ChatGPT Peer B",
		preview: "b.ts",
	});
	state.apply({ type: "tool_finish", id: "peer-b", content: "B", isError: false });

	const stream = buildActivityStream(state.snapshot().rows);
	expect(stream).toHaveLength(2);
	expect(stream[0]).toMatchObject({ actor: "ChatGPT Peer A", name: "Read" });
	expect(stream[1]).toMatchObject({ actor: "ChatGPT Peer B", name: "Read" });
	expect(stream[0]?.group).toBeUndefined();
	expect(stream[1]?.group).toBeUndefined();
});

test("local and external tools never merge into one activity group", () => {
	const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
	state.apply({ type: "tool_start", id: "local", name: "Read", preview: "local.ts" });
	state.apply({ type: "tool_finish", id: "local", content: "ok", isError: false });
	state.apply({
		type: "tool_start",
		id: "peer",
		name: "Read",
		actor: "ChatGPT Peer A",
		preview: "peer.ts",
	});
	state.apply({ type: "tool_finish", id: "peer", content: "ok", isError: false });

	const stream = buildActivityStream(state.snapshot().rows);
	expect(stream).toHaveLength(2);
	expect(stream[0]?.group).toBeDefined();
	expect(stream[1]).toMatchObject({ actor: "ChatGPT Peer A", name: "Read" });
	expect(stream[1]?.group).toBeUndefined();
});
