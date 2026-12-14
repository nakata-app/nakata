import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunTurnDeps, runTurn } from "./shared/run-turn.ts";

test("real runTurn can abort interpretation before history, main query, or tools run", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-turn-abort-"));
	const previousHome = process.env.HOME;
	const previousFlag = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	const previousPrompt = process.env._NAKATA_LAST_PROMPT;
	const controller = { current: null as AbortController | null };
	let signal: AbortSignal | undefined;
	let start!: () => void;
	const started = new Promise<void>(resolve => { start = resolve; });
	let mainCalls = 0;
	const deps = {
		ctx: { cwd: home },
		runtime: { signal: new AbortController().signal },
		sessionRef: { current: { id: "isolated-abort", path: join(home, "turn.jsonl") } },
		turnAcRef: controller,
		providerRef: { current: {
			completeSync: (_request: { signal?: AbortSignal }) => {
				signal = _request.signal;
				start();
				return new Promise<string>(() => {});
			},
			async *complete() { mainCalls++; throw new Error("main query must not run"); },
		} },
		modelRef: { current: "test" },
		hooks: { hasAnyHooks: false },
		onNotice: () => {},
		onEngineEvent: () => {},
	} as unknown as RunTurnDeps;
	try {
		process.env.HOME = home;
		process.env.SVELKA_COMPILE_INSTRUCTIONS = "1";
		const running = runTurn(deps, "başka çözüm dene ama ui'a dokunma");
		await started;
		expect(controller.current).not.toBeNull();
		controller.current!.abort();
		await running;
		expect(signal?.aborted).toBe(true);
		expect(controller.current).toBeNull();
		expect(mainCalls).toBe(0);
		expect(readdirSync(home)).toEqual([]);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousFlag === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = previousFlag;
		if (previousPrompt === undefined) delete process.env._NAKATA_LAST_PROMPT;
		else process.env._NAKATA_LAST_PROMPT = previousPrompt;
		rmSync(home, { recursive: true, force: true });
	}
});
