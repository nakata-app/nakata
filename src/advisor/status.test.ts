// B: live status lifecycle. Proves the advisor emits concise, non-verbose status
// lines through the canonical sink during a real review, and stays SILENT when
// disabled (so a user who never enabled the advisor sees nothing).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointRunner } from "./checkpoint-runner.ts";
import { ADVISOR_DEFAULTS, type AdvisorConfig } from "./config.ts";
import { advisorEvent } from "./events.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { advisorStatusLine, makeStatusEventSink, teeEventSinks } from "./status.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint, AdvisorVerdict } from "./types.ts";

let root: string;
let store: AdvisorStore;

function cfg(over: Partial<AdvisorConfig> = {}): AdvisorConfig {
	return { ...ADVISOR_DEFAULTS, enabled: true, ...over };
}
function checkpoint(): AdvisorCheckpoint {
	return {
		id: crypto.randomUUID(),
		taskId: "t1",
		createdAt: new Date().toISOString(),
		goal: "g",
		reason: "plan_review",
	};
}
function fixed(kind: AdvisorVerdict["verdict"], confidence = 0.9) {
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => ({
		checkpointId: cp.id,
		verdict: kind,
		confidence,
		summary: kind,
		findings: [],
		createdAt: new Date().toISOString(),
	}));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-status-"));
	store = new AdvisorStore({ root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("advisorStatusLine", () => {
	test("maps lifecycle events to concise lines", () => {
		expect(advisorStatusLine(advisorEvent("advisor.review.requested"))).toBe(
			"Advisor review requested",
		);
		expect(advisorStatusLine(advisorEvent("advisor.review.started"))).toBe("Advisor reviewing…");
		expect(
			advisorStatusLine(advisorEvent("advisor.verdict.received", { verdict: "REVISE", confidence: 0.8 })),
		).toBe("Advisor: REVISE (80%)");
		expect(advisorStatusLine(advisorEvent("advisor.review.timeout"))).toBe("Advisor review timed out");
		expect(advisorStatusLine(advisorEvent("advisor.review.failed"))).toBe("Advisor unavailable");
	});

	test("internal events produce no user-facing line", () => {
		expect(advisorStatusLine(advisorEvent("advisor.checkpoint.created"))).toBeNull();
		expect(advisorStatusLine(advisorEvent("advisor.review.skipped"))).toBeNull();
	});
});

describe("status sink during a real review", () => {
	test("a CONTINUE review emits requested → reviewing → verdict (no freeze, not verbose)", async () => {
		const lines: string[] = [];
		const sink = makeStatusEventSink((l) => lines.push(l));
		const runner = new CheckpointRunner(store, fixed("CONTINUE", 0.95), cfg(), sink);
		await runner.run({ checkpoint: checkpoint() });
		expect(lines).toEqual([
			"Advisor review requested",
			"Advisor reviewing…",
			"Advisor: CONTINUE (95%)",
		]);
	});

	test("disabled advisor emits NO status lines (invisible to existing users)", async () => {
		const lines: string[] = [];
		const sink = makeStatusEventSink((l) => lines.push(l));
		const runner = new CheckpointRunner(store, fixed("BLOCK"), cfg({ enabled: false }), sink);
		await runner.run({ checkpoint: checkpoint() });
		expect(lines).toEqual([]);
	});

	test("teeEventSinks fans out to multiple sinks and isolates a throwing one", async () => {
		const good: string[] = [];
		const tee = teeEventSinks(
			() => {
				throw new Error("bad sink");
			},
			makeStatusEventSink((l) => good.push(l)),
		);
		const runner = new CheckpointRunner(store, fixed("CONTINUE"), cfg(), tee);
		await runner.run({ checkpoint: checkpoint() });
		expect(good.length).toBeGreaterThan(0); // the good sink still received lines
	});
});
