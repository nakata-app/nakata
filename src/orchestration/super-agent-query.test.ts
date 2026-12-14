import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { createSession, readSession } from "../session/store.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { runSuperAgentQuery } from "./super-agent-query.ts";

function fixtureProvider(): LLMProvider {
	return {
		type: "openai",
		model: "fixture-model",
		async *complete(request: unknown) {
			const raw = JSON.stringify(request);
			const router = raw.includes("You are Nakata's task router");
			yield {
				type: "text",
				content: router
					? '{"action":"route","workerType":"research","reason":"fixture route","estimatedTokens":5}'
					: 'SUMMARY: Fixture completed.\\nCONFIDENCE: 90\\nFINDINGS: Durable SuperAgent result reached the host stream.\\nSVELKA_EVIDENCE: {"summary":"fixture","claims":[{"claim":"result returned","evidence":["fixture"]}],"verification":["read"],"uncertainties":[]}',
			};
			yield { type: "done", stopReason: "stop", usage: { input: 10, output: 12 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture-model"]; },
	} as unknown as LLMProvider;
}

test("SuperAgent adapter persists the request and emits a canonical EngineEvent result", async () => {
	const root = mkdtempSync(join(tmpdir(), "super-agent-query-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
	const session = createSession(cwd, home);
	const events = [];
	try {
		for await (const event of runSuperAgentQuery({
			context: {
				provider: fixtureProvider(),
				baseRegistry: new ToolRegistry(),
				baseCtx: { cwd, env: {}, readFileState: new Map() },
				cwd,
				home,
			},
			session,
			prompt: "Research this fixture topic",
		})) events.push(event);

		expect(events[0]?.type).toBe("turn_started");
		expect(events.some((event) => event.type === "text" && event.content?.includes("Durable SuperAgent result"))).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
		const transcript = readSession(session.id, cwd, home);
		expect(transcript.filter((message) => message.type === "user")).toHaveLength(1);
		expect(transcript.at(-1)?.type).toBe("assistant");
		expect(transcript.at(-1)?.content).toContain("Durable SuperAgent result");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
