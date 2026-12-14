import { expect, test } from "bun:test";
import { ensureMnemonicsDaemon } from "../src/memory/mnemonics-daemon.ts";
import { recordMemoryFeedback } from "../src/memory/mnemonics-feedback.ts";
import { retrieveTurnMemory } from "../src/memory/mnemonics-turn.ts";
import { writeTurnMemory } from "../src/memory/mnemonics-writeback.ts";

test("test children never inherit native memory access or daemon startup", async () => {
	const isolation = await import("./isolated-memory-env.ts").catch(() => null);
	expect(isolation?.isolatedMemoryEnv).toBeFunction();
	if (!isolation) return;
	const names = ["SVELKA_MNEMONICS_URL", "SVELKA_MEMORY_PER_TURN", "SVELKA_MEMORY_WRITEBACK", "SVELKA_MEMORY_FEEDBACK"];
	const previous = names.map(name => process.env[name]);
	const env = isolation.isolatedMemoryEnv({ SVELKA_MNEMONICS_URL: "http://127.0.0.1:7810", SVELKA_MEMORY_PER_TURN: "1" });
	for (const name of names) {
		if (env[name] === undefined) delete process.env[name];
		else process.env[name] = env[name];
	}
	let calls = 0;
	const fetchImpl = async () => { calls++; return new Response("{}"); };
	try {
		await ensureMnemonicsDaemon({ fetchImpl, spawnImpl: () => { calls++; return { unref() {} }; } });
		await retrieveTurnMemory({ query: "fixture", cwd: "/fixture", fetchImpl });
		await writeTurnMemory({ userText: "fixture", assistantText: "fixture result", sessionId: "fixture", cwd: "/fixture", fetchImpl });
		await recordMemoryFeedback({ ids: [1], success: false, fetchImpl });
		expect(calls).toBe(0);
	} finally {
		for (const [i, name] of names.entries()) {
			if (previous[i] === undefined) delete process.env[name];
			else process.env[name] = previous[i];
		}
	}
});
