import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processUserMessage } from "./orchestrator.ts";
import { gatherRepositoryFacts } from "./repository-context.ts";
import type { AgentMemoryProvider } from "./state.ts";

function memory() {
	let writes = 0;
	const store: AgentMemoryProvider = {
		getActiveTask: () => null,
		saveTaskState: (_cwd, state) => { writes++; return state; },
		appendRawMessage: () => { writes++; },
		getRawMessages: () => [],
	};
	return { store, writes: () => writes };
}

test("abort stops compiler before persisting a late model interpretation", async () => {
	const mem = memory();
	const ac = new AbortController();
	let release!: (value: string) => void;
	let requested!: () => void;
	const started = new Promise<void>(resolve => { requested = resolve; });
	const result = processUserMessage("/repo", "başka çözüm dene ama ui'a dokunma", {
		memory: mem.store, skipRepoContext: true, signal: ac.signal,
		complete: () => { requested(); return new Promise(resolve => { release = resolve; }); },
	});
	await started;
	ac.abort();
	await expect(result).rejects.toMatchObject({ name: "AbortError" });
	release('{"iteration_types":["IMPLEMENT"],"current_instruction":"wrong late result"}');
	await Promise.resolve();
	expect(mem.writes()).toBe(0);
});

test("compiler timeout cancels the side request and preserves raw instruction", async () => {
	const mem = memory();
	let requestSignal: AbortSignal | undefined;
	const raw = "başka çözüm dene ama ui'a dokunma";
	const result = await processUserMessage("/repo", raw, {
		memory: mem.store, skipRepoContext: true, timeoutMs: 10,
		complete: (_system, _user, options) => {
			requestSignal = options?.signal;
			return new Promise(() => {});
		},
	});
	expect(requestSignal?.aborted).toBe(true);
	expect(result.compiledInstruction).toBe(raw);
	expect(result.source).toBe("error-fallback");
	expect(mem.writes()).toBe(0);
});

test("already aborted repository context does not run git", async () => {
	const ac = new AbortController();
	ac.abort();
	await expect(gatherRepositoryFacts("/repo", { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
});

test("slow git leaves the event loop responsive and is cancelled promptly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "svelka-slow-git-"));
	const previousPath = process.env.PATH;
	const ac = new AbortController();
	let ticks = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	try {
		writeFileSync(join(dir, "git"), "#!/bin/sh\nexec /bin/sleep 2\n", { mode: 0o755 });
		process.env.PATH = dir;
		timer = setInterval(() => ticks++, 5);
		const pending = gatherRepositoryFacts(dir, { signal: ac.signal });
		await new Promise(resolve => setTimeout(resolve, 40));
		expect(ticks).toBeGreaterThan(0);
		const stopped = Date.now();
		ac.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(Date.now() - stopped).toBeLessThan(500);
	} finally {
		ac.abort();
		clearInterval(timer);
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the preflight model call gets a short budget by default, overridable", async () => {
	const { preflightBudgetMs } = await import("./orchestrator.ts");
	expect(preflightBudgetMs({})).toBe(1_200);
	expect(preflightBudgetMs({ SVELKA_COMPILE_TIMEOUT_MS: "4000" })).toBe(4000);
	expect(preflightBudgetMs({ SVELKA_COMPILE_TIMEOUT_MS: "nope" })).toBe(1_200);
});
