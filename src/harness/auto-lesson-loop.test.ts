// BOŞLUK A — rolling re-occurrence: a lesson whose cumulative counters look
// healthy but whose RECENT outcomes slid is flagged as harmful. The old logic
// only looked at lifetime successCount/useCount.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	closeLessonLoop,
	createAgentLesson,
	deriveLessonFromEpisode,
	autoHarnessEpisode,
	lessonRollingRatio,
	lessonHasCheckableClaim,
	listAgentLessons,
	recordLessonInjection,
	recordLessonUse,
	setLastInjectedLessons,
	getLastInjectedLessons,
	ROLLING_HARMFUL_RATIO,
	ROLLING_MIN_USES,
	ROLLING_WINDOW,
	suggestLessonsForEpisode,
	verifyLesson,
	consolidateLessons,
	lessonUtilityScore,
	type AgentLessonRecord,
} from "./auto-lesson.ts";

const HOME = `/tmp/svelka-lesson-loop-${process.pid}`;

function makeLesson(name: string) {
	return createAgentLesson({
		home: HOME,
		name,
		kind: "avoid",
		description: "test lesson",
		body: "avoid the thing",
		provenance: {
			episodeId: "ep-test",
			outcome: "FAILED",
			checks: [],
			failedTools: ["bash"],
		},
		tags: ["tool:bash"],
	}).record;
}

describe("lessonRollingRatio", () => {
	test("returns null below the minimum window", () => {
		makeLesson("rolling-min");
		let updated = recordLessonUse({ home: HOME, name: "rolling-min", success: true });
		for (let i = 1; i < ROLLING_MIN_USES - 1; i++) {
			updated = recordLessonUse({ home: HOME, name: "rolling-min", success: true });
		}
		expect(updated.recentUses.length).toBe(ROLLING_MIN_USES - 1);
		expect(lessonRollingRatio(updated)).toBeNull();
	});

test("rolling window drops old outcomes: recent streak reads 1.0 over 10", () => {
		makeLesson("rolling-ratio");
			// Four failures + eleven successes = 15 assessed uses. Creation itself is
			// not a use. The window (10 newest) is all successes.
		for (let i = 0; i < 4; i++) recordLessonUse({ home: HOME, name: "rolling-ratio", success: false });
		for (let i = 0; i < 10; i++) recordLessonUse({ home: HOME, name: "rolling-ratio", success: true });
		const updated = recordLessonUse({ home: HOME, name: "rolling-ratio", success: true });
		expect(updated.recentUses.length).toBeLessThanOrEqual(ROLLING_WINDOW);
		expect(lessonRollingRatio(updated)).toBe(1);
			expect(updated.successCount / updated.useCount).toBeCloseTo(11 / 15, 2);
	});

	test("a recent slide is visible even when the lifetime ratio is healthy", () => {
		makeLesson("rolling-slide");
		// 10 early successes, then 7 straight failures: lifetime 10/17 ≈ 0.59
		// (healthy by the old bar) but the rolling window is all failures.
		for (let i = 0; i < 10; i++) recordLessonUse({ home: HOME, name: "rolling-slide", success: true });
		for (let i = 0; i < 7; i++) recordLessonUse({ home: HOME, name: "rolling-slide", success: false });
		const updated = recordLessonUse({ home: HOME, name: "rolling-slide", success: false });
		const rolling = lessonRollingRatio(updated);
		expect(rolling).not.toBeNull();
		expect(rolling!).toBeLessThanOrEqual(ROLLING_HARMFUL_RATIO);
		// Sanity: the cumulative ratio alone would NOT have triggered the old bar.
		expect(updated.successCount / updated.useCount).toBeGreaterThan(0.5);
	});

	test("the window is capped at ROLLING_WINDOW", () => {
		makeLesson("rolling-cap");
		for (let i = 0; i < 30; i++) {
			recordLessonUse({ home: HOME, name: "rolling-cap", success: i % 2 === 0 });
		}
		const updated = recordLessonUse({ home: HOME, name: "rolling-cap", success: true });
		expect(updated.recentUses.length).toBe(ROLLING_WINDOW);
	});
});

describe("actionable automatic lesson creation", () => {
	function failedEpisode(id: string, concrete: boolean): EpisodeOutcome {
		return {
			version: 1,
			episodeId: id,
			sessionId: "session",
			repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
			hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
			toolTrace: concrete
				? [{ sequence: 1, name: "Bash", inputHash: "input", resultHash: "result", isError: true, durationMs: 1 }]
				: [],
			workspace: { beforeHash: "before", afterHash: "before" },
			mutations: [],
			checks: [],
			stopReason: concrete ? "command failed" : "stop",
			durationMs: 1,
			tokens: { input: 1, output: 1 },
			costUsd: 0,
			outcome: "FAILED",
			startedAt: "2026-01-01T00:00:00.000Z",
			finishedAt: "2026-01-01T00:00:01.000Z",
		};
	}

	test("does not learn from a failed label without a concrete failure signal", () => {
		const home = mkdtempSync(join(tmpdir(), "auto-lesson-quality-"));
		try {
			expect(autoHarnessEpisode({
				home,
				taskContext: "Repair API retry handling",
				episode: failedEpisode("empty-failure", false),
			})).toBeNull();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("repeated concrete failures strengthen one task-scoped lesson", () => {
		const home = mkdtempSync(join(tmpdir(), "auto-lesson-quality-"));
		try {
			const first = autoHarnessEpisode({
				home,
				taskContext: "Repair API retry handling",
				episode: failedEpisode("failure-one", true),
			});
			const firstRecord = listAgentLessons(home)[0];
			const second = autoHarnessEpisode({
				home,
				taskContext: "Repair API retry handling",
				episode: failedEpisode("failure-two", true),
			});
			expect(first?.name).toBe(second?.name);
			const records = listAgentLessons(home);
			expect(records).toHaveLength(1);
			expect(records[0].useCount).toBe(0);
			expect(records[0].lastUsedAt).toBe(firstRecord.lastUsedAt);
			expect(records[0].body).toContain("Repair API retry handling");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("suggestLessonsForEpisode (BOŞLUK B selective binding)", () => {
	test("excludes lessons whose rolling window is currently harmful", () => {
		createAgentLesson({
			home: HOME,
			name: "suggest-harmful",
			kind: "avoid",
			description: "avoid failing bash",
			body: "avoid",
			provenance: { episodeId: "e", outcome: "FAILED", checks: [], failedTools: ["bash"] },
			tags: ["tool:bash", "failure"],
		});
		// 5 straight failures: rolling ratio 0.0, below the harmful bar.
		for (let i = 0; i < 5; i++) {
			recordLessonUse({ home: HOME, name: "suggest-harmful", success: false });
		}
		const suggestions = suggestLessonsForEpisode({
			home: HOME,
			episode: {
				outcome: "FAILED",
				toolTrace: [
				{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
			],
				checks: [],
			},
		});
		expect(suggestions.find((l) => l.name === "suggest-harmful")).toBeUndefined();
	});

	test("returns healthy lessons that match the failed tool", () => {
		createAgentLesson({
			home: HOME,
			name: "suggest-healthy",
			kind: "avoid",
			description: "avoid failing bash",
			body: "avoid",
			provenance: { episodeId: "e", outcome: "FAILED", checks: [], failedTools: ["bash"] },
			tags: ["tool:bash", "failure"],
		});
		const suggestions = suggestLessonsForEpisode({
			home: HOME,
			episode: {
				outcome: "FAILED",
				toolTrace: [
				{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
			],
				checks: [],
			},
		});
		expect(suggestions.some((l) => l.name === "suggest-healthy")).toBe(true);
	});
});

describe("closeLessonLoop rolling archive (BOŞLUK A wiring)", () => {
	test("a healthy-cumulative but rolling-slid lesson is archived", () => {
		createAgentLesson({
			home: HOME,
			name: "close-loop-slide",
			kind: "avoid",
			description: "avoid failing bash",
			body: "avoid",
			provenance: { episodeId: "e", outcome: "FAILED", checks: [], failedTools: ["bash"] },
			tags: ["tool:bash", "failure"],
		});
		// 10 early successes then 7 failures: cumulative 10/17 ≈ 0.59 (healthy
		// by the old bar) but the rolling window is all failures.
		for (let i = 0; i < 10; i++) recordLessonUse({ home: HOME, name: "close-loop-slide", success: true });
		for (let i = 0; i < 7; i++) recordLessonUse({ home: HOME, name: "close-loop-slide", success: false });
		const { archived } = closeLessonLoop({
			home: HOME,
			episode: {
				version: 1,
				episodeId: "ep-loop",
				sessionId: "s",
				repository: { initialHead: "h", attestation: "a" } as never,
				hashes: { model: "m", prompt: "p", toolSchema: "t" },
				toolTrace: [
					{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
				],
				workspace: { beforeHash: "b", afterHash: "a" },
				mutations: [],
				checks: [],
				stopReason: "error",
				durationMs: 1,
				tokens: { input: 1, output: 1 },
				costUsd: 0,
				outcome: "FAILED",
				startedAt: "2026-01-01",
				finishedAt: "2026-01-01",
			},
		});
		expect(archived).toContain("close-loop-slide");
	});
});

describe("deriveLessonFromEpisode", () => {
	const baseEpisode = {
		version: 1 as const,
		episodeId: "ep-derive-1234",
		sessionId: "s",
		repository: { initialHead: "h", attestation: "a" } as never,
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		workspace: { beforeHash: "b", afterHash: "a" },
		stopReason: "stop",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		startedAt: "2026-01-01",
		finishedAt: "2026-01-01",
	} as unknown as EpisodeOutcome;

	test("VERIFIED with mutations derives a 'do' lesson with passed-check tags", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "VERIFIED",
			mutations: [{ path: "src/a.ts", kind: "modified" }],
			checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
			toolTrace: [],
		});
		expect(derived).not.toBeNull();
		expect(derived!.kind).toBe("do");
		expect(derived!.name.startsWith("verified-do-")).toBe(true);
		expect(derived!.tags).toContain("check:unit");
		expect(derived!.provenance.checks).toContain("unit");
	});

	test("VERIFIED lesson body names the changed files and passed checks (concrete, not generic)", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "VERIFIED",
			mutations: [
				{ path: "src/a.ts", kind: "modified" },
				{ path: "src/b.ts", kind: "added" },
			],
			checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
			toolTrace: [],
		});
		expect(derived).not.toBeNull();
		expect(derived!.body).toContain("src/a.ts (modified)");
		expect(derived!.body).toContain("src/b.ts (added)");
		expect(derived!.body).toContain("unit");
	});

	test("FAILED lesson body names the failed checks (concrete failure signal)", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "FAILED",
			mutations: [],
			checks: [{ name: "unit", status: "failed", required: true, durationMs: 1 }],
			toolTrace: [
				{ sequence: 0, name: "write_file", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
			],
		});
		expect(derived).not.toBeNull();
		expect(derived!.kind).toBe("avoid");
		expect(derived!.body).toContain("unit");
	});

	test("VERIFIED without mutations derives nothing (no claim to repeat)", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "VERIFIED",
			mutations: [],
			checks: [],
			toolTrace: [],
		});
		expect(derived).toBeNull();
	});

	test("FAILED with an errored tool derives an 'avoid' lesson naming the tool", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "FAILED",
			mutations: [],
			checks: [{ name: "unit", status: "failed", required: true, durationMs: 1 }],
			toolTrace: [
				{ sequence: 0, name: "write_file", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
			],
		});
		expect(derived).not.toBeNull();
		expect(derived!.kind).toBe("avoid");
		expect(derived!.provenance.failedTools).toContain("write_file");
		expect(derived!.tags).toContain("tool:write_file");
		expect(derived!.tags).toContain("check:unit");
	});

	test("INCONCLUSIVE derives nothing (no actionable signal, avoids noise)", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "INCONCLUSIVE",
			mutations: [],
			checks: [],
			toolTrace: [{ sequence: 0, name: "read", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 }],
		});
		expect(derived).toBeNull();
	});

	test("FAILED with clean tools/checks but a 429 stop reason derives an avoid lesson (reported gap)", () => {
		// Reported: episode FAILED with 2 mutations, all checks passed, no errored
		// tool, stopReason "429 status code (no body)" — the old signal filter
		// rejected it as noise even though the failure is concrete and actionable.
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "FAILED",
			stopReason: "429 status code (no body)",
			mutations: [{ path: "src/a.ts", kind: "modified" }],
			checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
			toolTrace: [{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 }],
		});
		expect(derived).not.toBeNull();
		expect(derived!.kind).toBe("avoid");
		expect(derived!.tags).toContain("reason:rate_limit");
		expect(derived!.body).toContain("429");
		expect(derived!.body).toContain("Switch provider/model");
	});

	test("FAILED with a generic stop reason and clean signals derives nothing (no false noise)", () => {
		const derived = deriveLessonFromEpisode({
			...baseEpisode,
			outcome: "FAILED",
			stopReason: "stop",
			mutations: [{ path: "src/a.ts", kind: "modified" }],
			checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
			toolTrace: [],
		});
		expect(derived).toBeNull();
	});
});

describe("selective scoring (marker trap regression)", () => {
	test("a failed episode scores ONLY avoid-lessons matching its failed tool", () => {
		createAgentLesson({
			home: HOME,
			name: "avoid-bash-only",
			kind: "avoid",
			description: "avoid bash failures",
			body: "avoid",
			provenance: { episodeId: "e1", outcome: "FAILED", checks: [], failedTools: ["bash"] },
			tags: ["tool:bash"],
		});
		createAgentLesson({
			home: HOME,
			name: "avoid-edit-only",
			kind: "avoid",
			description: "avoid edit failures",
			body: "avoid",
			provenance: { episodeId: "e2", outcome: "FAILED", checks: [], failedTools: ["edit"] },
			tags: ["tool:edit"],
		});
		const { scored } = closeLessonLoop({
			home: HOME,
			episode: {
				version: 1,
				episodeId: "ep-fail-bash",
				sessionId: "s",
				repository: { initialHead: "h", attestation: "a" } as never,
				hashes: { model: "m", prompt: "p", toolSchema: "t" },
				toolTrace: [
					{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
				],
				workspace: { beforeHash: "b", afterHash: "a" },
				mutations: [],
				checks: [],
				stopReason: "error",
				durationMs: 1,
				tokens: { input: 1, output: 1 },
				costUsd: 0,
				outcome: "FAILED",
				startedAt: "2026-01-01",
				finishedAt: "2026-01-01",
			},
		});
		expect(scored).toContain("avoid-bash-only");
		expect(scored).not.toContain("avoid-edit-only");
	});

	test("a succeeded episode scores ONLY do-lessons matching its passed check", () => {
		createAgentLesson({
			home: HOME,
			name: "do-unit",
			kind: "do",
			description: "repeat unit-checked sequences",
			body: "repeat",
			provenance: { episodeId: "e3", outcome: "VERIFIED", checks: ["unit"], failedTools: [] },
			tags: ["check:unit"],
		});
		createAgentLesson({
			home: HOME,
			name: "do-integration",
			kind: "do",
			description: "repeat integration-checked sequences",
			body: "repeat",
			provenance: { episodeId: "e4", outcome: "VERIFIED", checks: ["integration"], failedTools: [] },
			tags: ["check:integration"],
		});
		const { scored } = closeLessonLoop({
			home: HOME,
			episode: {
				version: 1,
				episodeId: "ep-ok-unit",
				sessionId: "s",
				repository: { initialHead: "h", attestation: "a" } as never,
				hashes: { model: "m", prompt: "p", toolSchema: "t" },
				toolTrace: [
					{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
				],
				workspace: { beforeHash: "b", afterHash: "a" },
				mutations: [{ path: "src/a.ts", kind: "modified" }],
				checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
				stopReason: "stop",
				durationMs: 1,
				tokens: { input: 1, output: 1 },
				costUsd: 0,
				outcome: "VERIFIED",
				startedAt: "2026-01-01",
				finishedAt: "2026-01-01",
			},
		});
		expect(scored).toContain("do-unit");
		expect(scored).not.toContain("do-integration");
	});

	test("a VERIFIED episode with NO mutations scores nothing (chat-only turn)", () => {
		// A conversational turn still leaves a tool trace (status checks, inbox
		// reads), and do-lessons carry broad `tool:*` tags, so tag matching alone
		// made every chat-only turn reinforce every do-lesson. The mirror rule:
		// deriveLessonFromEpisode refuses to mint a do-lesson from a mutation-less
		// VERIFIED episode; scoring must refuse to reinforce from one too.
		createAgentLesson({
			home: HOME,
			name: "do-tool-tag",
			kind: "do",
			description: "repeat tool-using sequences",
			body: "repeat",
			provenance: { episodeId: "e5", outcome: "VERIFIED", checks: [], failedTools: [] },
			tags: ["tool:bash"],
		});
		const { scored } = closeLessonLoop({
			home: HOME,
			episode: {
				version: 1,
				episodeId: "ep-chat-only",
				sessionId: "s",
				repository: { initialHead: "h", attestation: "a" } as never,
				hashes: { model: "m", prompt: "p", toolSchema: "t" },
				toolTrace: [
					{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
				],
				workspace: { beforeHash: "b", afterHash: "b" },
				mutations: [],
				checks: [],
				stopReason: "stop",
				durationMs: 1,
				tokens: { input: 1, output: 1 },
				costUsd: 0,
				outcome: "VERIFIED",
				startedAt: "2026-01-01",
				finishedAt: "2026-01-01",
			},
		});
		expect(scored).toEqual([]);
	});

	test("suggestLessonsForEpisode applies the kind guard (no cross-kind noise)", () => {
		createAgentLesson({
			home: HOME,
			name: "do-with-bash",
			kind: "do",
			description: "repeat bash-based verified sequence",
			body: "repeat",
			provenance: { episodeId: "e5", outcome: "VERIFIED", checks: [], failedTools: [] },
			tags: ["tool:bash"],
		});
		createAgentLesson({
			home: HOME,
			name: "avoid-with-bash",
			kind: "avoid",
			description: "avoid bash failures",
			body: "avoid",
			provenance: { episodeId: "e6", outcome: "FAILED", checks: [], failedTools: ["bash"] },
			tags: ["tool:bash"],
		});
		const suggestions = suggestLessonsForEpisode({
			home: HOME,
			episode: {
				outcome: "FAILED",
				toolTrace: [
					{ sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
				],
				checks: [],
			},
		});
		expect(suggestions.some((l) => l.name === "avoid-with-bash")).toBe(true);
		expect(suggestions.some((l) => l.name === "do-with-bash")).toBe(false);
	});
});

describe("recordLessonInjection", () => {
	test("bumps injectionCount and lastInjectedAt without touching outcome counters", () => {
		makeLesson("inject-evidence");
		const before = recordLessonUse({ home: HOME, name: "inject-evidence", success: true });
		const injected = recordLessonInjection({ home: HOME, name: "inject-evidence" });
		expect(injected.injectionCount).toBe(1);
		expect(injected.lastInjectedAt).toBeTruthy();
		// Outcome counters are untouched by injection evidence.
		expect(injected.useCount).toBe(before.useCount);
		expect(injected.successCount).toBe(before.successCount);
		expect(injected.failureCount).toBe(before.failureCount);
	});

	test("accumulates across multiple injections", () => {
		makeLesson("inject-accumulate");
		recordLessonInjection({ home: HOME, name: "inject-accumulate" });
		const second = recordLessonInjection({ home: HOME, name: "inject-accumulate" });
		expect(second.injectionCount).toBe(2);
	});

	test("readRecord defaults injectionCount to 0 for legacy records", () => {
		// A record created before the field existed must read back with 0, not undefined.
		makeLesson("inject-legacy");
		const listed = listAgentLessons(HOME).find((l) => l.name === "inject-legacy");
		expect(listed).toBeTruthy();
		expect(listed!.injectionCount).toBe(0);
		expect(listed!.lastInjectedAt).toBeNull();
	});
});

describe("verifyLesson checkable claim", () => {
	test("a claim living only in the BODY (empty description) still verifies", () => {
		// createAgentLesson fills an empty description with a default, so force a
		// sparse description on the returned record via spread. A lesson whose
		// description carries no checkable claim but whose body names the concrete
		// command must still verify after a success.
		const record = createAgentLesson({
			home: HOME,
			name: "verify-body-only",
			kind: "do",
			description: "",
			body: "run `bun install` then `bun test src/harness`",
			provenance: {
				episodeId: "ep-verify-body",
				outcome: "VERIFIED",
				checks: [],
				failedTools: [],
			},
			tags: ["tool:bash"],
		}).record;
		const sparse = { ...record, description: "" };
		expect(lessonHasCheckableClaim(sparse.description)).toBe(false);
		expect(lessonHasCheckableClaim(sparse.body)).toBe(true);
    const observed = { ...recordLessonUse({ home: HOME, name: "verify-body-only", success: true }), description: "" };
    expect(observed.successCount).toBeGreaterThanOrEqual(1);
    const verified = verifyLesson(observed);
    expect(verified.verified).toBe(true);
  });
});

describe("injection-gated scoring (GAP F2)", () => {
  function verifiedBashEpisode(episodeId: string) {
    return {
      version: 1,
      episodeId,
      sessionId: "s",
      repository: { initialHead: "h", attestation: "a" } as never,
      hashes: { model: "m", prompt: "p", toolSchema: "t" },
      toolTrace: [
        { sequence: 0, name: "bash", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
      ],
      workspace: { beforeHash: "b", afterHash: "a" },
      mutations: [{ path: "src/a.ts", kind: "modified" }],
      checks: [{ name: "unit", status: "passed", required: true, durationMs: 1 }],
      stopReason: "stop",
      durationMs: 1,
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      outcome: "VERIFIED",
      startedAt: "2026-01-01",
      finishedAt: "2026-01-01",
    } as never;
  }

  function makeDoLesson(name: string) {
    createAgentLesson({
      home: HOME,
      name,
      kind: "do",
      description: "repeat bash unit sequences",
      body: "repeat",
      provenance: { episodeId: "e", outcome: "VERIFIED", checks: ["unit"], failedTools: [] },
      tags: ["tool:bash", "check:unit"],
    });
  }

  test("a tag-matching lesson that was NOT injected scores nothing", () => {
    makeDoLesson("gate-carried");
    makeDoLesson("gate-phantom");
    const { scored } = closeLessonLoop({
      home: HOME,
      episode: verifiedBashEpisode("ep-gate"),
      injectedLessonNames: ["gate-carried"],
    });
    expect(scored).toContain("gate-carried");
    expect(scored).not.toContain("gate-phantom");
  });

  test("an explicitly empty injected set scores nothing", () => {
    makeDoLesson("gate-empty");
    const { scored } = closeLessonLoop({
      home: HOME,
      episode: verifiedBashEpisode("ep-gate-empty"),
      injectedLessonNames: [],
    });
    expect(scored).not.toContain("gate-empty");
  });

  test("omitted injected set preserves legacy tag-only scoring", () => {
    makeDoLesson("gate-legacy");
    const { scored } = closeLessonLoop({
      home: HOME,
      episode: verifiedBashEpisode("ep-gate-legacy"),
    });
    expect(scored).toContain("gate-legacy");
  });

  test("set/getLastInjectedLessons round-trips per home", () => {
    setLastInjectedLessons(HOME, ["a", "b"]);
    expect(getLastInjectedLessons(HOME)).toEqual(["a", "b"]);
    // A different home is isolated.
    expect(getLastInjectedLessons(`${HOME}-other`)).toBeUndefined();
  });
});

describe("lessonUtilityScore & capacity pruning (arXiv:2610.34938)", () => {
  test("lessonUtilityScore rewards verified status, net success, and recency", () => {
    const now = Date.now();
    const verified: AgentLessonRecord = {
      name: "v",
      kind: "do",
      description: "v",
      body: "b",
      createdAt: new Date(now).toISOString(),
      lastUsedAt: new Date(now).toISOString(),
      useCount: 10,
      successCount: 10,
      failureCount: 0,
      recentUses: [],
      provenance: { episodeId: "e", outcome: "VERIFIED", checks: [], failedTools: [] },
      tags: [],
      verified: true,
      injectionCount: 1,
      lastInjectedAt: null,
    };

    const unverified: AgentLessonRecord = {
      ...verified,
      name: "u",
      verified: false,
      successCount: 1,
      failureCount: 5,
    };

    const vScore = lessonUtilityScore(verified, now);
    const uScore = lessonUtilityScore(unverified, now);
    expect(vScore).toBeGreaterThan(uScore);
    // Verified bonus (+50) + net success (10 * 3 = 30) + recency (30) = 110
    expect(vScore).toBe(110);
  });

  test("consolidateLessons prunes excess lessons when capacity is exceeded", () => {
    const capHome = mkdtempSync(join(tmpdir(), "cap-test-"));
    try {
      // Create 5 distinct lessons
      for (let i = 1; i <= 5; i++) {
        createAgentLesson({
          home: capHome,
          name: `lesson-item-${i}`,
          kind: "do",
          description: `Unique description ${i}`,
          body: `body ${i}`,
          provenance: { episodeId: `ep-${i}`, outcome: "VERIFIED", checks: [], failedTools: [] },
          tags: ["tool:read"],
        });
      }

      // Consolidate with maxActiveLessons = 3
      const res = consolidateLessons(capHome, { maxActiveLessons: 3 });
      expect(res.archived.length).toBe(2);
      expect(res.kept).toBe(3);

      const remaining = listAgentLessons(capHome);
      expect(remaining.length).toBe(3);
    } finally {
      rmSync(capHome, { recursive: true, force: true });
    }
  });

  test("consolidateLessons prunes stale unverified lessons sooner than verified ones", () => {
    const staleHome = mkdtempSync(join(tmpdir(), "stale-test-"));
    try {
      const past20Days = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();

      // Create an unverified lesson with lastUsed 20 days ago (past the 14-day unverified TTL)
      const unverified = createAgentLesson({
        home: staleHome,
        name: "stale-unverified",
        kind: "avoid",
        description: "Stale unverified lesson",
        body: "avoid",
        provenance: { episodeId: "ep-u", outcome: "FAILED", checks: [], failedTools: [] },
        tags: ["tool:read"],
      }).record;
      // Manually set past timestamp
      const unvPath = join(staleHome, ".svelka", "learning", "lessons", "records", "stale-unverified.json");
      const unvRecord = { ...unverified, lastUsedAt: past20Days, verified: false, successCount: 0 };
      writeFileSync(unvPath, JSON.stringify(unvRecord, null, 2));

      // Create a verified lesson also used 20 days ago (within the 90-day verified TTL)
      const verified = createAgentLesson({
        home: staleHome,
        name: "active-verified",
        kind: "do",
        description: "Active verified lesson `bun test`",
        body: "run bun test",
        provenance: { episodeId: "ep-v", outcome: "VERIFIED", checks: [], failedTools: [] },
        tags: ["tool:bash"],
      }).record;
      const vPath = join(staleHome, ".svelka", "learning", "lessons", "records", "active-verified.json");
      const vRecord = { ...verified, lastUsedAt: past20Days, verified: true, successCount: 3 };
      writeFileSync(vPath, JSON.stringify(vRecord, null, 2));

      const res = consolidateLessons(staleHome);
      expect(res.archived).toContain("stale-unverified");
      expect(res.archived).not.toContain("active-verified");

      const remaining = listAgentLessons(staleHome);
      expect(remaining.map((r) => r.name)).toEqual(["active-verified"]);
    } finally {
      rmSync(staleHome, { recursive: true, force: true });
    }
  });

  test("consolidateLessons keeps same-description lessons isolated across repos", () => {
    const repoHome = mkdtempSync(join(tmpdir(), "repo-scope-"));
    try {
      createAgentLesson({
        home: repoHome,
        name: "shared-lesson",
        kind: "do",
        description: "Run bun test before committing",
        body: "Run bun test in repo A",
        provenance: { episodeId: "ep-a", outcome: "VERIFIED", checks: ["bun test"], failedTools: [] },
        applicability: {
          cwdDigest: "digest-repo-a",
          triggerTokens: ["test"],
          requiredChecks: ["bun test"],
          supportingEpisodeIds: ["ep-a"],
        },
      });
      createAgentLesson({
        home: repoHome,
        name: "shared-lesson",
        kind: "do",
        description: "Run bun test before committing",
        body: "Run bun test in repo B",
        provenance: { episodeId: "ep-b", outcome: "VERIFIED", checks: ["bun test"], failedTools: [] },
        applicability: {
          cwdDigest: "digest-repo-b",
          triggerTokens: ["test"],
          requiredChecks: ["bun test"],
          supportingEpisodeIds: ["ep-b"],
        },
      });
      const res = consolidateLessons(repoHome);
      expect(res.merged).toEqual([]);
      expect(listAgentLessons(repoHome)).toHaveLength(2);
    } finally {
      rmSync(repoHome, { recursive: true, force: true });
    }
  });
});

