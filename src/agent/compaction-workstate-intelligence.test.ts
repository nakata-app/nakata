import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import {
	expectedSessionRewriteFingerprint,
	sessionTranscriptFingerprint,
} from "../session/rewrite-guard.ts";
import type { ConversationMessage } from "../types/core.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import { emptyWorkState, extractWorkStateUpdate, type WorkState } from "./workstate.ts";

const internal = (content: string): ConversationMessage =>
	({ type: "system", content, internalSystem: true }) as ConversationMessage;

function fixtureState(): WorkState {
	return {
		...emptyWorkState(),
		objective: "release",
		importantDetails: ["watch tests"],
		workState: {
			completed: ["build"],
			active: ["smoke", "deploy"],
			blocked: ["smoke", "approval"],
		},
		nextMove: "verify",
		relevantFiles: ["./scripts/deploy.sh"],
	};
}

function providerReturning(
	output: string,
	onRequest?: (messages: ConversationMessage[]) => void,
): LLMProvider {
	return {
		completeSync: async (request: { messages: ConversationMessage[] }) => {
			onRequest?.(request.messages);
			return output;
		},
	} as unknown as LLMProvider;
}

const conversation = (): ConversationMessage[] => [
	internal("IMMUTABLE CACHE PREFIX A"),
	internal("IMMUTABLE CACHE PREFIX B"),
	{ type: "user", content: "Implement the release." },
	{ type: "assistant", content: "Starting." },
	{ type: "user", content: "Run checks." },
	{ type: "assistant", content: "Running." },
	{ type: "user", content: "Keep the results." },
	{ type: "assistant", content: "Acknowledged." },
];

describe("GEN-044 anchored compaction intelligence — cache/diagnostics 5/5", () => {
	test("1/5: repeated compactions keep the exact leading internalSystem prefix", async () => {
		let summarizedInternal = 0;
		const provider = providerReturning("<summary>Updated.</summary>", (messages) => {
			summarizedInternal += messages.filter((m) => m.content.includes("IMMUTABLE CACHE PREFIX")).length;
		});
		const original = conversation();
		const first = await compactAnchored(original, provider, "test", { keepRecent: 2 });
		const second = await compactAnchored(first.messages, provider, "test", {
			keepRecent: 2,
			previousSummary: first.summary,
		});
		for (const result of [first, second]) {
			expect(result.messages.slice(0, 2)).toEqual(original.slice(0, 2));
			expect(result.messages.slice(0, 2).map((m) => m.content)).toEqual([
				"IMMUTABLE CACHE PREFIX A", "IMMUTABLE CACHE PREFIX B",
			]);
		}
		expect(summarizedInternal).toBe(0);
	});

	test("2/5: tail of a 4,000-char observation survives NEW_MESSAGES", async () => {
		const diagnostic = "FAIL src/auth.test.ts: AssertionError: expected 401 to be 200";
		const log = "build banner\n" + "x".repeat(3700) + "\n" + diagnostic + "\nexit code 1";
		let prompt = "";
		const messages = [
			...conversation().slice(0, 4),
			{ type: "tool_result", content: log, toolCallId: "old", toolName: "build", isError: true },
			...conversation().slice(-4),
		] as ConversationMessage[];
		await compactAnchored(messages, providerReturning("<summary>ok</summary>", (sent) => {
			prompt = sent.at(-1)?.content ?? "";
		}), "test", { keepRecent: 2, previousSummary: "Previous", maxToolOutputChars: 5000 });
		const excerpt = prompt.split("<new_messages>")[1]?.split("</new_messages>")[0] ?? "";
		expect(excerpt).toContain(diagnostic);
		expect(excerpt).toContain("exit code 1");
	});

	test("3/5: 80,000-char old tool result never reaches the summariser unbounded", async () => {
		const huge = "banner\n" + "x".repeat(79_000) + "\nerror TS2345: bad type\nexit code 1";
		let captured: ConversationMessage[] = [];
		const messages = [
			...conversation().slice(0, 4),
			{ type: "tool_result", content: huge, toolCallId: "old", toolName: "build", isError: true },
			...conversation().slice(-4),
		] as ConversationMessage[];
		await compactAnchored(messages, providerReturning("<summary>ok</summary>", (sent) => {
			captured = sent;
		}), "test", { keepRecent: 2, previousSummary: "Previous", maxToolOutputChars: 1500 });
		// Aged observations are folded into bounded evidence rather than shipped
		// as raw tool_result blobs; the failure lines must survive the fold.
		const joined = captured.map((m) => String(m.content ?? "")).join("\n");
		expect(joined).toContain("error TS2345");
		expect(joined).not.toContain("x".repeat(79_000));
		expect(Math.max(...captured.map((m) => String(m.content ?? "").length))).toBeLessThan(3000);
		expect(captured.at(-1)?.content).toContain("error TS2345");
	});

	test("4/5: valid work-state block invokes anchored callback exactly once", async () => {
		const updated = {
			objective: "release", workState: { completed: ["build", "smoke"], active: ["deploy"], blocked: [] },
			nextMove: "ship", importantDetails: ["tests pass"], relevantFiles: ["src/main.ts"],
		};
		let called = 0;
		let received: WorkState | undefined;
		const result = await compactAnchored(
			conversation(),
			providerReturning("<summary>done</summary>\n<work_state_json>" +
				JSON.stringify(updated) + "</work_state_json>"),
			"test",
			{
				keepRecent: 2, workState: fixtureState(),
				onWorkStateUpdate: (state) => { called++; received = state; },
			},
		);
		expect(called).toBe(1);
		expect(received?.workState.completed).toEqual(["build", "smoke"]);
		expect(result.workStateUpdate?.nextMove).toBe("ship");
	});

	test("5/5: rewrite-base fingerprint matches pre-compaction transcript with prefix", async () => {
		const original = conversation();
		const result = await compactAnchored(
			original, providerReturning("<summary>updated</summary>"), "test", { keepRecent: 2 },
		);
		expect(result.messages[0]).toEqual(original[0]);
		expect(expectedSessionRewriteFingerprint(result.messages)).toBe(
			sessionTranscriptFingerprint(original),
		);
	});
});

const tagged = (body: string): string => "<work_state_json>" + body + "</work_state_json>";

describe("GEN-044 WorkState extraction intelligence — 6/6", () => {
	test("1/6: last real block wins over analysis placeholder", () => {
		const raw = "<analysis>Updating " + tagged("placeholder") + " fields.</analysis>\n" +
			tagged('{"nextMove":"real update"}');
		expect(extractWorkStateUpdate(raw, fixtureState())?.nextMove).toBe("real update");
	});

	test("2/6: fenced/prose-wrapped balanced object works, malformed/array do not", () => {
		const fence = String.fromCharCode(96).repeat(3);
		const raw = tagged('Some notes:\n' + fence + 'json\n{"nextMove":"escaped { bracket } text",' +
			'"importantDetails":["braces {inside}"]}\n' + fence + '\nAll done.');
		const updated = extractWorkStateUpdate(raw, fixtureState());
		expect(updated?.nextMove).toBe("escaped { bracket } text");
		expect(updated?.importantDetails).toEqual(["braces {inside}"]);
		expect(extractWorkStateUpdate(tagged("{bozuk"), fixtureState())).toBeNull();
		expect(extractWorkStateUpdate(tagged("[1,2]"), fixtureState())).toBeNull();
	});

	test("3/6: partial completed update drops stale active and blocked items", () => {
		const state = extractWorkStateUpdate(
			tagged('{"workState":{"completed":["build","smoke"]}}'), fixtureState(),
		);
		expect(state?.workState.completed).toEqual(["build", "smoke"]);
		expect(state?.workState.active).toEqual(["deploy"]);
		expect(state?.workState.blocked).toEqual(["approval"]);
	});

	test("4/6: details and work groups deduplicate by normalized key", () => {
		const state = extractWorkStateUpdate(tagged(JSON.stringify({
			importantDetails: ["  Watch  tests  ", "watch tests", "ship cleanly"],
			workState: {
				completed: [" Build ", "build", "done"],
				active: ["Smoke ", " smoke", "deploy", "deploy"],
				blocked: [" smoke", "approval", "APPROVAL"],
			},
		})), fixtureState());
		expect(state?.importantDetails).toEqual(["Watch  tests", "ship cleanly"]);
		expect(state?.workState.completed).toEqual(["Build", "done"]);
		expect(state?.workState.active).toEqual(["Smoke", "deploy"]);
		expect(state?.workState.blocked).toEqual(["approval"]);
	});

	test("5/6: relative file paths normalize and deduplicate", () => {
		const state = extractWorkStateUpdate(tagged(JSON.stringify({
			relevantFiles: ["./scripts/deploy.sh", "scripts//deploy.sh", " ././src//app.ts ", "src/app.ts", " "],
		})), fixtureState());
		expect(state?.relevantFiles).toEqual(["scripts/deploy.sh", "src/app.ts"]);
	});

	test("6/6: ephemeral macOS/temp paths never persist (q_leak=0)", () => {
		const state = extractWorkStateUpdate(tagged(JSON.stringify({
			relevantFiles: [
				"/tmp/scratch.ts", "/private/tmp/cache.txt", "/var/tmp/log",
				"/var/folders/xx/yy", "/private/var/folders/ab/cd/T/out.json",
				"scripts/deploy.sh", "src/app.ts",
			],
		})), fixtureState());
		expect(state?.relevantFiles).toEqual(["scripts/deploy.sh", "src/app.ts"]);
		const leak = (state?.relevantFiles ?? []).filter((file) =>
			/^\/(?:tmp|private\/tmp|var\/tmp|var\/folders|private\/var\/folders)/.test(file),
		).length;
		expect(leak).toBe(0);
	});
});
