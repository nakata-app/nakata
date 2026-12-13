import { describe, expect, test } from "bun:test";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	classifyStopReason,
	deriveLessonFromEpisode,
	summarizeEpisodeSignals,
	topicTagsFromTaskContext,
} from "./auto-lesson-derivation.ts";

describe("auto-lesson-derivation", () => {
	test("topicTagsFromTaskContext splits camelCase while keeping SQLite intact", () => {
		const tags = topicTagsFromTaskContext("Repair SQLiteStore parseRetryAfterMs backoff");
		expect(tags).toContain("topic:sqlitestore");
		expect(tags).toContain("topic:sqlite");
		expect(tags).toContain("topic:parseretryafterms");
		expect(tags).toContain("topic:retry");
		expect(tags).not.toContain("topic:repair"); // stopword
	});

	test("classifyStopReason separates real failure classes from normal terminal reasons", () => {
		expect(classifyStopReason(undefined)).toBeNull();
		expect(classifyStopReason("end_turn")).toBeNull();
		expect(classifyStopReason("stop")).toBeNull();
		expect(classifyStopReason("429 quota exceeded")).toBe("rate_limit");
		expect(classifyStopReason("HTTP 503 overloaded")).toBe("provider_overload");
		expect(classifyStopReason("prompt is too long")).toBe("context_overflow");
		expect(classifyStopReason("doom loop detected")).toBe("loop_detected");
		expect(classifyStopReason("max_turns reached")).toBe("turn_cap");
		expect(classifyStopReason("provider stream stalled")).toBe("stream_stall");
		expect(classifyStopReason("request timeout")).toBe("aborted");
		expect(classifyStopReason("unexpected ECONNRESET")).toBe("terminal_error");
	});

	test("summarizeEpisodeSignals deduplicates tool names and builds positive/negative tags", () => {
		const summary = summarizeEpisodeSignals({
			toolTrace: [
				{ name: "Read", sequence: 0, inputHash: "a", resultHash: "b", isError: false, durationMs: 10 },
				{ name: "Read", sequence: 1, inputHash: "c", resultHash: "d", isError: false, durationMs: 12 },
				{ name: "Bash", sequence: 2, inputHash: "e", resultHash: "f", isError: true, durationMs: 25 },
				{ name: "Bash", sequence: 3, inputHash: "g", resultHash: "h", isError: true, durationMs: 30 },
			],
			checks: [
				{ name: "tsc", status: "passed", required: true, durationMs: 100 },
				{ name: "unit", status: "failed", required: true, durationMs: 200 },
			],
			stopReason: "429 rate limit",
		});
		expect(summary.usedTools).toEqual(["Read"]);
		expect(summary.failedTools).toEqual(["Bash"]);
		expect(summary.positiveTags).toEqual(["check:tsc", "tool:Read"]);
		expect(summary.negativeTags).toEqual(["tool:Bash", "check:unit", "reason:rate_limit"]);
	});

	test("deriveLessonFromEpisode builds redacted failure lesson from stopReason alone", () => {
		const episode: EpisodeOutcome = {
			version: 1,
			episodeId: "ep-secret-1",
			sessionId: "sess-1",
			repository: { cwdDigest: "d", initialHead: null, attestation: "att" },
			hashes: { model: "m", prompt: "p", toolSchema: "t" },
			workspace: { beforeHash: "a", afterHash: "a" },
			outcome: "FAILED",
			stopReason: "HTTP 429 api_key=sk-1234567890abcdef rate limit",
			toolTrace: [],
			checks: [],
			mutations: [],
			startedAt: "2026-12-05T00:00:00.000Z",
			finishedAt: "2026-12-05T00:00:01.000Z",
			durationMs: 1000,
			tokens: { input: 10, output: 5 },
			costUsd: 0,
		};
		const derived = deriveLessonFromEpisode(episode, "Deploy worker endpoint");
		expect(derived).not.toBeNull();
		expect(derived?.kind).toBe("avoid");
		expect(derived?.tags).toContain("reason:rate_limit");
		expect(derived?.body).not.toContain("sk-1234567890abcdef");
		expect(derived?.body).toContain("429");
	});
});
