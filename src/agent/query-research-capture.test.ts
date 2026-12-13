import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { readResearchExperiences } from "../research/experience.ts";
import { readEpisodeOutcomes } from "../evolution/store.ts";

function provider(): LLMProvider {
	return {
		type: "openai",
		model: "test-model",
		complete: async function* () {
			yield { type: "text", content: "done" };
			yield { type: "done", stopReason: "stop", usage: { input: 120, output: 5 } };
		},
		completeSync: async () => { throw new Error("unexpected sync call"); },
		healthCheck: async () => true,
		listModels: async () => ["test-model"],
	};
}

test("research opt-in captures sanitized episode even when local evolution learning is off", async () => {
	const home = mkdtempSync(join(tmpdir(), "query-research-"));
	const cwd = join(home, "workspace");
	mkdirSync(cwd);
	try {
		for await (const _event of runQuery({
			provider: provider(),
			model: "test-model",
			systemPrompt: "private system prompt",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "" }),
			messages: [{ type: "user", content: "private user request" }],
			evolution: { enabled: false, home, cwd },
			research: { enabled: true, home },
			corrections: { enabled: false },
			compact: { enabled: false },
			maxTurns: 1,
		})) { /* drain */ }

		const rows = readResearchExperiences(home);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.provider).toBe("openai");
		expect(rows[0]?.model).toBe("test-model");
		expect(rows[0]?.taskShape).toBe("chat");
		expect(JSON.stringify(rows[0])).not.toContain("private user request");
		expect(JSON.stringify(rows[0])).not.toContain("private system prompt");
		expect(readEpisodeOutcomes({ home })).toEqual([]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
