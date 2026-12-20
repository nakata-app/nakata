import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeCorrectionPrompt } from "./observer.ts";
import { readCorrectionState } from "./store.ts";

// The correction store keys off runtimeHome(), which reads SVELKA_RUNTIME_HOME
// (os.homedir() is cached and ignores a mid-process HOME change), so isolate via that env.
describe("open preference polarity for explicitly marked corrections", () => {
	let home: string;
	let prev: string | undefined;
	let prevNakata: string | undefined;
	beforeEach(() => {
		prev = process.env.SVELKA_RUNTIME_HOME;
		prevNakata = process.env.NAKATA_RUNTIME_HOME;
		// The store refuses a path whose ancestry holds a symlink, and macOS tmpdir
		// sits under the /var -> /private/var link, so resolve before creating.
		home = mkdtempSync(join(realpathSync(tmpdir()), "observer-polarity-"));
		process.env.SVELKA_RUNTIME_HOME = home;
		// nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
		// shadow the temp home and pollute the operator's real corrections.
		process.env.NAKATA_RUNTIME_HOME = home;
	});
	afterEach(() => {
		if (prev === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prev;
		if (prevNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakata;
		rmSync(home, { recursive: true, force: true });
	});

	function learn(text: string) {
		observeCorrectionPrompt({ text, sessionId: `s-${Math.random().toString(36).slice(2)}` } as never);
		const state = readCorrectionState();
		const stored = state.candidates.find((c) => text.includes(c.statement ?? "\u0000"));
		expect(stored).toBeDefined();
		return stored!;
	}

	test("a Turkish imperative negation is stored as negate, not affirm", () => {
		const stored = learn("bundan sonra done yazma");
		expect(stored.polarity).toBe("negate");
		expect(stored.statement).toBe("done yazma");
	});

	test("a Turkish negation keeps its own wording instead of gaining a do-not prefix", () => {
		const stored = learn("bundan sonra bana sorma, otonom devam et");
		expect(stored.polarity).toBe("negate");
		expect(stored.statement).toBe("bana sorma, otonom devam et");
		expect(String(stored.statement).startsWith("do not ")).toBe(false);
	});

	test("an English do-not clause keeps the canonical do-not prefix", () => {
		const stored = learn("from now on do not call me chief");
		expect(stored.polarity).toBe("negate");
		expect(stored.statement).toBe("do not call me chief");
	});

	test("a plain affirmative stays affirm", () => {
		const stored = learn("bundan sonra kisa cevap ver");
		expect(stored.polarity).toBe("affirm");
	});

	// -ma/-me is also how adverbs and conjunctions end, and only a verb stem
	// ending in a consonant actually negates. "daima" must not read as a prohibition.
	test("a word merely ending in -ma is not read as a prohibition", () => {
		const stored = learn("bundan sonra daima kisa yaz");
		expect(stored.polarity).toBe("affirm");
	});

	// "never" is stripped as an explicit negative marker before normalization, so the
	// statement must be canonicalized back to the do-not form (and its polarity kept),
	// otherwise the negated candidate collides with the affirmative one.
	test("an English never clause canonicalizes to do-not", () => {
		observeCorrectionPrompt({ text: "Never call me sir", sessionId: "s-never" } as never);
		const stored = readCorrectionState().candidates[0];
		expect(stored?.polarity).toBe("negate");
		expect(stored?.statement).toBe("do not call me sir");
	});

	test("a never clause after a repeat marker keeps its negation", () => {
		observeCorrectionPrompt({ text: "from now on never call me sir", sessionId: "s-never-marker" } as never);
		const stored = readCorrectionState().candidates[0];
		expect(stored?.polarity).toBe("negate");
		expect(stored?.statement).toBe("do not call me sir");
	});

	// "asla başlatmadın" is an accusation about the past, not a lasting rule;
	// storing it produced the nonsense record "do not başlatmadın" (2026-10-20).
	test("a past-tense accusation is not stored as a preference", () => {
		observeCorrectionPrompt({ text: "asla başlatmadın", sessionId: "s-accusation" } as never);
		const state = readCorrectionState();
		expect(state.candidates.filter((c) => c.status !== "rejected")).toHaveLength(0);
	});

	test("an explicitly marked negation is not double-negated", () => {
		const stored = learn("asla done yazma");
		expect(stored.statement).toBe("done yazma");
	});

	test("Turkish letters fold so the same rule shares one conflictKey", () => {
		const a = learn("asla iş bitince done yazma");
		const b = learn("asla is bitince done yazma");
		expect(a.conflictKey).toBe(b.conflictKey);
	});
});
