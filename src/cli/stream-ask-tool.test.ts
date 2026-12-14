// The real AskUserQuestion tool driven through the --ask-stdin channel the
// way headless wires it (ctx.askUser = createStdinAsker(...)). Covers the
// contract between the two: the host's answer reaches the model verbatim, and
// a dismissal is reported as such instead of a silently invented choice.
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { askUserQuestionTool } from "../tools/ask-user-question.ts";
import type { ToolContext } from "../tools/types.ts";
import { createStdinAsker } from "./stream-ask.ts";

function hostedContext() {
	const input = new PassThrough();
	const asked: Array<{ id: string; question: string }> = [];
	const ctx = {
		cwd: process.cwd(),
		env: {},
		readFileState: new Map(),
		askUser: createStdinAsker({
			write: (line) => asked.push(JSON.parse(line)),
			input,
		}),
	} as unknown as ToolContext;
	// Host side: answer each question as soon as it is emitted.
	const answerWith = (reply: (q: { id: string }) => object) => {
		const timer = setInterval(() => {
			const q = asked.shift();
			if (q) input.write(`${JSON.stringify({ type: "ask_answer", id: q.id, ...reply(q) })}\n`);
		}, 5);
		return () => clearInterval(timer);
	};
	return { ctx, answerWith };
}

const input = {
	questions: [
		{
			question: "Delete the build folder?",
			header: "Cleanup",
			options: [{ label: "Yes" }, { label: "No" }],
		},
	],
};

describe("AskUserQuestion over --ask-stdin", () => {
	test("the host's answer reaches the model, not the first option", async () => {
		const { ctx, answerWith } = hostedContext();
		const stop = answerWith(() => ({ answers: ["No"] }));
		const result = await askUserQuestionTool.execute(input, ctx);
		stop();
		expect(result.content).toContain("Q: Delete the build folder?");
		expect(result.content).toContain("A: No");
		expect(result.content).not.toContain("auto-selected");
	});

	test("a dismissal is reported to the model as failed input", async () => {
		const { ctx, answerWith } = hostedContext();
		const stop = answerWith(() => ({ dismissed: true }));
		const result = await askUserQuestionTool.execute(input, ctx);
		stop();
		expect(result.content).toContain("interactive input failed: dismissed by the user");
	});
});
