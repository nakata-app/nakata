import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HARVEST_OFFER_THRESHOLD,
	harvestSessions,
	markHarvestOffered,
	recordScannedSessionCount,
	recordTasteHistoryDecision,
	shouldAutoHarvestTaste,
	shouldOfferHarvest,
	shouldShowTasteAxis,
	tasteHistoryDecision,
	type HarvestDeps,
} from "./session-harvest.ts";

test("production startup wires one-time taste onboarding plus silent accepted refresh", () => {
	const entry = readFileSync(new URL("../tui2/entry.ts", import.meta.url), "utf8");
	expect(entry.includes("shouldShowTasteAxis(")).toBe(true);
	expect(entry.includes("shouldAutoHarvestTaste(")).toBe(true);
	expect(entry.includes("await showStartupPicker(tasteAxis)")).toBe(true);
	expect(entry.includes("recordTasteHistoryDecision(")).toBe(true);
	expect(entry.includes('accepted ? "accepted" : "declined"')).toBe(true);
});

// Minimal candidate shape for the pure decision (only scope is read).
const personal = { scope: "personal" } as never;
const project = { scope: "project" } as never;

describe("startup taste axis: one-time decision", () => {
	let home: string;
	let prev: string | undefined;
	let prevNakata: string | undefined;
	beforeEach(() => {
		prev = process.env.SVELKA_RUNTIME_HOME;
		prevNakata = process.env.NAKATA_RUNTIME_HOME;
		home = mkdtempSync(join(tmpdir(), "taste-axis-once-"));
		process.env.SVELKA_RUNTIME_HOME = home;
		// nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
		// shadow the temp home and read the operator's real sessions.
		process.env.NAKATA_RUNTIME_HOME = home;
	});
	afterEach(() => {
		if (prev === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prev;
		if (prevNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakata;
		rmSync(home, { recursive: true, force: true });
	});

	const KEY = "/proj/x";

	test("below the session threshold never shows the axis", () => {
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: HARVEST_OFFER_THRESHOLD - 1 })).toBe(false);
	});

	test("never decided + enough sessions shows exactly one onboarding axis", () => {
		expect(tasteHistoryDecision(KEY)).toBeUndefined();
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: HARVEST_OFFER_THRESHOLD })).toBe(true);
	});

	test("accepted decision never re-shows and silently learns only after new sessions", () => {
		recordTasteHistoryDecision(KEY, "accepted");
		recordScannedSessionCount(KEY, 20);
		expect(tasteHistoryDecision(KEY)).toBe("accepted");
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: 25 })).toBe(false);
		expect(shouldAutoHarvestTaste({ projectKey: KEY, sessionCount: 20 })).toBe(false);
		expect(shouldAutoHarvestTaste({ projectKey: KEY, sessionCount: 21 })).toBe(true);
	});

	test("declined decision never re-shows and never auto-harvests", () => {
		recordTasteHistoryDecision(KEY, "declined");
		expect(tasteHistoryDecision(KEY)).toBe("declined");
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: 50 })).toBe(false);
		expect(shouldAutoHarvestTaste({ projectKey: KEY, sessionCount: 50 })).toBe(false);
	});

	test("legacy offered marker migrates to accepted and does not nag existing users", () => {
		markHarvestOffered(KEY);
		recordScannedSessionCount(KEY, 20);
		expect(tasteHistoryDecision(KEY)).toBe("accepted");
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: 25 })).toBe(false);
		expect(shouldAutoHarvestTaste({ projectKey: KEY, sessionCount: 25 })).toBe(true);
	});

	test("existing personal preferences do not pre-empt the first explicit onboarding choice", () => {
		expect(shouldShowTasteAxis({ projectKey: KEY, sessionCount: HARVEST_OFFER_THRESHOLD })).toBe(true);
	});
});

// Build injectable deps over an in-memory fixture so the harvest never touches
// the real session store or ~/.svelka. sessions maps id -> messages; noticeFor
// decides which user text yields a "saved"/"learned" notice.
function makeDeps(
	sessions: Record<string, Array<{ type: string; content: string }>>,
	noticeFor: (text: string, sessionId: string) => "saved" | "learned" | null,
	opts: { unreadable?: Set<string> } = {},
): HarvestDeps {
	return {
		listSessions: ((_cwd: string, _home?: string, _o?: unknown) =>
			Object.keys(sessions).map((id) => ({ id, seq: 0 }))) as HarvestDeps["listSessions"],
		readSession: ((id: string) => {
			if (opts.unreadable?.has(id)) throw new Error("unreadable");
			return sessions[id] ?? [];
		}) as unknown as HarvestDeps["readSession"],
		observeCorrectionPrompt: (({ text, sessionId }: { text: string; sessionId: string }) => {
			const kind = noticeFor(text, sessionId);
			if (!kind) return undefined;
			return { kind, label: text, scope: "personal", message: "" };
		}) as HarvestDeps["observeCorrectionPrompt"],
	};
}

describe("harvestSessions", () => {
	test("counts sessions and only user messages", () => {
		const deps = makeDeps(
			{
				s1: [
					{ type: "user", content: "always use tabs" },
					{ type: "assistant", content: "ok" },
					{ type: "tool_result", content: "noise" },
				],
				s2: [{ type: "user", content: "no em-dash" }],
			},
			() => null,
		);
		const s = harvestSessions({ cwd: "/p" }, deps);
		expect(s.sessions).toBe(2);
		expect(s.messages).toBe(2); // two user messages, assistant/tool skipped
		expect(s.evidence).toBe(0);
	});

	test("skips empty / whitespace user text", () => {
		const deps = makeDeps({ s1: [{ type: "user", content: "   " }, { type: "user", content: "" }] }, () => "saved");
		const s = harvestSessions({ cwd: "/p" }, deps);
		expect(s.messages).toBe(0);
		expect(s.evidence).toBe(0);
	});

	test("tallies evidence and promoted rules", () => {
		const deps = makeDeps(
			{
				s1: [{ type: "user", content: "pref-a" }, { type: "user", content: "pref-b" }],
				s2: [{ type: "user", content: "pref-a" }],
			},
			(text) => (text === "pref-a" ? "learned" : text === "pref-b" ? "saved" : null),
		);
		const s = harvestSessions({ cwd: "/p" }, deps);
		expect(s.messages).toBe(3);
		expect(s.evidence).toBe(3); // pref-a x2 + pref-b x1 all yielded a notice
		expect(s.promoted).toBe(2); // both pref-a notices came back "learned"
	});

	test("an unreadable session is skipped, not fatal", () => {
		const deps = makeDeps(
			{ good: [{ type: "user", content: "x" }], bad: [{ type: "user", content: "y" }] },
			() => "saved",
			{ unreadable: new Set(["bad"]) },
		);
		const s = harvestSessions({ cwd: "/p" }, deps);
		expect(s.sessions).toBe(2); // both enumerated
		expect(s.messages).toBe(1); // only the readable one contributed
		expect(s.evidence).toBe(1);
	});
});

describe("shouldOfferHarvest", () => {
	const enough = HARVEST_OFFER_THRESHOLD;

	test("offers on a fresh project with enough sessions", () => {
		expect(
			shouldOfferHarvest({ alreadyOffered: false, state: { candidates: [] }, sessionCount: enough }),
		).toBe(true);
	});

	test("never offers twice (marker already written)", () => {
		expect(
			shouldOfferHarvest({ alreadyOffered: true, state: { candidates: [] }, sessionCount: 100 }),
		).toBe(false);
	});

	test("does not offer below the session threshold", () => {
		expect(
			shouldOfferHarvest({ alreadyOffered: false, state: { candidates: [] }, sessionCount: enough - 1 }),
		).toBe(false);
	});

	test("does not offer once a personal preference is already learned", () => {
		expect(
			shouldOfferHarvest({ alreadyOffered: false, state: { candidates: [personal] }, sessionCount: 100 }),
		).toBe(false);
	});

	test("project-only candidates do not suppress the offer", () => {
		expect(
			shouldOfferHarvest({ alreadyOffered: false, state: { candidates: [project] }, sessionCount: enough }),
		).toBe(true);
	});
});
