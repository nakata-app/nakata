import { describe, expect, test } from "bun:test";
import { groupAttempts, dist, dominantSegment } from "./latency-analyze.ts";
import type { LatencyMark } from "./latency-probe.ts";

const m = (stage: LatencyMark["stage"], at: number, meta?: LatencyMark["meta"]): LatencyMark => ({
	stage,
	at,
	meta,
});

describe("latency-analyze", () => {
	test("groups a streaming attempt with all stages observed", () => {
		const marks: LatencyMark[] = [
			m("dispatch_start", 0, { provider: "openai", model: "deepseek-chat", streaming: true }),
			m("request_sent", 2),
			m("stream_open", 800),
			m("first_event", 820),
			m("first_content", 850),
			m("stream_end", 1200, { inputTokens: 30000, outputTokens: 200, cachedTokens: 25000 }),
		];
		const [a] = groupAttempts(marks);
		expect(a.ttftMs).toBe(850);
		expect(a.genMs).toBe(350);
		expect(a.meta.provider).toBe("openai");
		expect(a.meta.cachedTokens).toBe(25000);
		// No segment spans an unobservable stage.
		expect(a.segments.every((s) => !s.spansUnobservable)).toBe(true);
		// The dominant observed segment is request_sent->stream_open (network+server).
		expect(dominantSegment([a]).label).toBe("request_sent->stream_open");
	});

	test("marks a gap across an unobservable stage (non-streaming provider)", () => {
		// Zenith blocks on res.json(): no first_event/first_content distinction;
		// only dispatch_start, request_sent, and stream_end are markable.
		const marks: LatencyMark[] = [
			m("dispatch_start", 0, { provider: "zenith", model: "grok-4-5", streaming: false }),
			m("request_sent", 3),
			m("stream_end", 5000, { unobservable: ["stream_open", "first_event", "first_content"] }),
		];
		const [a] = groupAttempts(marks);
		const spanning = a.segments.find((s) => s.spansUnobservable);
		expect(spanning?.from).toBe("request_sent");
		expect(spanning?.to).toBe("stream_end");
		expect(a.ttftMs).toBeNull(); // first_content never observed -> not inferred
	});

	test("splits multiple attempts at each dispatch_start (retry/fallback)", () => {
		const marks: LatencyMark[] = [
			m("dispatch_start", 0, { attempt: 1, provider: "openai" }),
			m("request_sent", 1),
			m("stream_end", 100),
			m("dispatch_start", 200, { attempt: 2, provider: "deepseek" }),
			m("request_sent", 201),
			m("first_content", 900),
			m("stream_end", 1500),
		];
		const attempts = groupAttempts(marks);
		expect(attempts.length).toBe(2);
		expect(attempts[0].meta.attempt).toBe(1);
		expect(attempts[1].meta.provider).toBe("deepseek");
		expect(attempts[1].ttftMs).toBe(700);
	});

	test("dist computes robust percentiles", () => {
		const d = dist([100, 200, 300, 400, 1000]);
		expect(d.n).toBe(5);
		expect(d.min).toBe(100);
		expect(d.max).toBe(1000);
		expect(d.p50).toBe(300);
	});

	test("dist handles empty input", () => {
		expect(dist([]).n).toBe(0);
	});
});

test("interleaved streams retain dispatch order and independent first content", () => {
	const a = { requestId: "a" };
	const b = { requestId: "b" };
	const attempts = groupAttempts([
		m("dispatch_start", 1, a), m("dispatch_start", 2, b),
		m("first_content", 3, b), m("first_content", 4, b),
		m("stream_end", 5, b), m("first_content", 8, a), m("stream_end", 10, a),
	]);
	expect(attempts.map(x => [x.ttftMs, x.genMs])).toEqual([[7, 2], [1, 2]]);
});
