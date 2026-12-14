import { expect, test } from "bun:test";
import { shouldAutoResume, remainingAutoResumeTurns, DEFAULT_AUTO_RESUME_CONFIG, type StopReason } from "./auto-resume.ts";

test("başlamadan önce kalan bütçe koşuyu sınırlar ve bozuk sayacı reddeder", () => {
	expect(remainingAutoResumeTurns(499, 200)).toBe(1);
	expect(remainingAutoResumeTurns(500, 200)).toBe(0);
	expect(remainingAutoResumeTurns(0, 3)).toBe(3);
	expect(remainingAutoResumeTurns(498)).toBe(2);
	for (const invalid of ["499", NaN, -1, Infinity, null, 1.5]) {
		expect(() => remainingAutoResumeTurns(invalid, 200)).toThrow();
	}
});

test("tüm devam nedenleri kalıcı toplam tur bütçesinde durur", () => {
	const stops: StopReason[] = [
		{ kind: "max_time", elapsedMs: 1000 },
		{ kind: "provider_error", message: "429", attempt: 1 },
		{ kind: "context_pressure", tokensUsed: 100, maxContext: 100, consecutive: 1 },
		{ kind: "max_turns", turns: 2 },
	];
	for (const stop of stops) {
		expect(shouldAutoResume(stop, DEFAULT_AUTO_RESUME_CONFIG, 500).action).toBe("abort");
		expect(shouldAutoResume(stop, DEFAULT_AUTO_RESUME_CONFIG, 499).action).toBe("resume");
	}
	for (const kind of ["done", "user_interrupt"] as const) {
		expect(shouldAutoResume({ kind }, DEFAULT_AUTO_RESUME_CONFIG, 500).action).toBe("stop");
	}
});
