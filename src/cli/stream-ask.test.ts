import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createStdinAsker } from "./stream-ask.ts";

const question = {
	question: "Delete the build folder?",
	header: "Cleanup",
	options: [{ label: "Yes", description: "rm -rf dist" }, { label: "No" }],
};

function harness(signal?: AbortSignal) {
	const input = new PassThrough();
	const written: string[] = [];
	let n = 0;
	const ask = createStdinAsker({
		write: (line) => written.push(line),
		input,
		signal,
		newId: () => `q${++n}`,
	});
	const answer = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
	return { input, written, ask, answer };
}

describe("stream-json AskUserQuestion channel", () => {
	test("emits one ask_user line and resolves with the matching answer", async () => {
		const h = harness();
		const pending = h.ask(question);
		expect(h.written).toHaveLength(1);
		expect(JSON.parse(h.written[0]!)).toEqual({
			type: "ask_user",
			id: "q1",
			question: "Delete the build folder?",
			header: "Cleanup",
			options: [{ label: "Yes", description: "rm -rf dist" }, { label: "No" }],
			multiSelect: false,
		});
		h.answer({ type: "ask_answer", id: "q1", answers: ["No"] });
		expect(await pending).toEqual(["No"]);
	});

	test("ignores noise and answers for other ids", async () => {
		const h = harness();
		const pending = h.ask(question);
		h.input.write("not json\n");
		h.answer({ type: "something_else", id: "q1" });
		h.answer({ type: "ask_answer", id: "zzz", answers: ["Yes"] });
		h.answer({ type: "ask_answer", id: "q1", answers: ["Yes", 7, "No"] });
		expect(await pending).toEqual(["Yes", "No"]);
	});

	test("a dismissal rejects so the tool reports it instead of guessing", async () => {
		const h = harness();
		const pending = h.ask(question);
		h.answer({ type: "ask_answer", id: "q1", dismissed: true });
		await expect(pending).rejects.toThrow("dismissed by the user");
	});

	test("closed stdin rejects pending and future questions", async () => {
		const h = harness();
		const pending = h.ask(question);
		h.input.end();
		await expect(pending).rejects.toThrow("answer channel closed");
		await expect(h.ask(question)).rejects.toThrow("answer channel closed");
	});

	test("an aborted run rejects the pending question", async () => {
		const ac = new AbortController();
		const h = harness(ac.signal);
		const pending = h.ask(question);
		ac.abort();
		await expect(pending).rejects.toThrow("run aborted");
	});
});
