import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./loop-controller.ts", import.meta.url), "utf8");

function section(start: string, end: string): string {
	const from = source.indexOf(start);
	const to = source.indexOf(end, from + start.length);
	if (from < 0 || to < 0) throw new Error(`missing loop-controller section: ${start}`);
	return source.slice(from, to);
}

test("autonomous continuation does not re-read legacy DONE after Act decision", () => {
	const continuation = section("const continueLoopAfterTurn", "const readDoneSentinel");
	expect(continuation).not.toContain("readDoneSentinel");
	expect(continuation).not.toContain("deriveCompletionState");
	expect(source).not.toContain("deriveCompletionState");
});

test("autonomous stop is enacted directly instead of re-entering continuation policy", () => {
	const dispatch = section("const dispatchContinuation", "const configureLoop");
	const stopCase = dispatch.slice(dispatch.indexOf('case "stop"'), dispatch.indexOf('case "blocked"'));
	expect(stopCase).toContain("stopLoop()");
	expect(stopCase).not.toContain("continueLoopAfterTurn()");
});
