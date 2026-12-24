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

	test("task directive starting with 'asla' is never stored as a preference", () => {
		const notice = observeCorrectionPrompt({
			text: "asla bilgi kaybı olamyacak sekilde kurgula ve tekrar kos",
			sessionId: "s-task-directive",
		} as never);
		expect(notice).toBeUndefined();
		expect(readCorrectionState().candidates).toHaveLength(0);
	});

	test("free-text 'from now on' and 'never' clauses are ignored", () => {
		observeCorrectionPrompt({ text: "from now on do not call me chief", sessionId: "s-open-en" } as never);
		observeCorrectionPrompt({ text: "Never call me sir", sessionId: "s-never" } as never);
		observeCorrectionPrompt({ text: "from now on never call me sir", sessionId: "s-never-marker" } as never);
		observeCorrectionPrompt({ text: "bundan sonra done yazma", sessionId: "s-open-tr" } as never);
		expect(readCorrectionState().candidates).toHaveLength(0);
	});

	test("a past-tense accusation is not stored as a preference", () => {
		observeCorrectionPrompt({ text: "asla başlatmadın", sessionId: "s-accusation" } as never);
		expect(readCorrectionState().candidates).toHaveLength(0);
	});

	test("closed style atoms are still learned", () => {
		const notice = observeCorrectionPrompt({
			text: "bundan sonra kısa cevap ver",
			sessionId: "s-closed",
		} as never);
		expect(notice?.message).toBe("✓ Preference learned: concise responses · personal");
		const stored = readCorrectionState().candidates[0];
		expect(stored?.statement).toBe("keep responses concise");
	});
});
