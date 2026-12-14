import { describe, expect, it } from "bun:test";
import {
	type BestOfCandidate,
	parseBestOfN,
	parseJudgeWinner,
	pickBestCandidate,
} from "./best-of-n.ts";

function makeCandidate(overrides: Partial<BestOfCandidate> = {}): BestOfCandidate {
	return {
		index: 0,
		exitCode: 0,
		isError: false,
		result: "done",
		sessionId: "sess-1",
		worktreePath: "/tmp/wt-0",
		branch: "branch-0",
		rawStdout: '{"type":"result","is_error":false,"result":"done"}\n',
		stderrTail: "",
		terminalState: "success",
		totalTokens: 100,
		...overrides,
	};
}

describe("parseBestOfN", () => {
	it("returns null when flag absent", () => {
		expect(parseBestOfN(["-p", "hello"])).toEqual({ kind: "ok", n: null });
	});

	it("parses valid --best-of-n", () => {
		expect(parseBestOfN(["--best-of-n", "3"])).toEqual({ kind: "ok", n: 3 });
		expect(parseBestOfN(["--best-of-n=4"])).toEqual({ kind: "ok", n: 4 });
	});

	it("rejects non-integer or out of bounds N", () => {
		expect(parseBestOfN(["--best-of-n", "abc"]).kind).toBe("error");
		expect(parseBestOfN(["--best-of-n", "1"]).kind).toBe("error"); // min 2
		expect(parseBestOfN(["--best-of-n", "9"]).kind).toBe("error"); // max 5
	});
});

describe("parseJudgeWinner", () => {
	it("extracts winner index from judge prose", () => {
		const prose = "Candidate 0 had minor flaws, but Candidate 1 was concise and correct.\nWINNER: 1";
		expect(parseJudgeWinner(prose, 2)).toBe(1);
	});

	it("returns null on missing or out-of-range winner line", () => {
		expect(parseJudgeWinner("Looks good to me", 2)).toBe(null);
		expect(parseJudgeWinner("WINNER: 5", 2)).toBe(null);
	});
});

describe("pickBestCandidate (Anti-Reward-Hacking & Quality)", () => {
	it("does NOT prefer longer text over concise correct results (anti-verbosity-hack)", () => {
		const concise = makeCandidate({
			index: 0,
			result: "42",
			terminalState: "success",
			totalTokens: 50,
		});

		const rambling = makeCandidate({
			index: 1,
			result: "The answer to your question after extensive thought is 42, which I calculated via...",
			terminalState: "success",
			totalTokens: 500,
		});

		// Both succeeded cleanly; concise has lower token cost and should win over rambling
		const winner = pickBestCandidate([concise, rambling]);
		expect(winner.index).toBe(0);
	});

	it("prefers clean exit over failed exit", () => {
		const failed = makeCandidate({
			index: 0,
			exitCode: 1,
			isError: true,
			result: "error occurred",
		});

		const ok = makeCandidate({
			index: 1,
			exitCode: 0,
			isError: false,
			result: "all tests passed",
		});

		const winner = pickBestCandidate([failed, ok]);
		expect(winner.index).toBe(1);
	});

	it("prefers terminalState 'success' over 'budget_exhausted'", () => {
		const exhausted = makeCandidate({
			index: 0,
			terminalState: "budget_exhausted",
		});

		const success = makeCandidate({
			index: 1,
			terminalState: "success",
		});

		const winner = pickBestCandidate([exhausted, success]);
		expect(winner.index).toBe(1);
	});

	it("breaks ties with lower token usage", () => {
		const expensive = makeCandidate({
			index: 0,
			totalTokens: 2000,
		});

		const efficient = makeCandidate({
			index: 1,
			totalTokens: 800,
		});

		const winner = pickBestCandidate([expensive, efficient]);
		expect(winner.index).toBe(1);
	});

	it("throws on empty candidate list", () => {
		expect(() => pickBestCandidate([])).toThrow();
	});
});
