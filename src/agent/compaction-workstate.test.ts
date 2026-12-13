import { describe, it, expect } from "bun:test";
import { compact } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import { compactAndPersist } from "./query.ts";
import { appendMessage, createSession, readSession } from "../session/store.ts";
import {
	emptyWorkState,
	extractWorkStateUpdate,
	loadWorkState,
	workStatePath,
	workStatePromptBlock,
	type WorkState,
} from "./workstate.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { mkdtempSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const messages: ConversationMessage[] = Array.from({ length: 10 }, (_, i) => ({
	type: i % 2 ? "assistant" : "user",
	content: `mesaj ${i}`,
}));

function baseState(): WorkState {
	return {
		...emptyWorkState(),
		objective: "deploy fix",
		workState: { completed: ["build"], active: ["smoke"], blocked: [] },
		nextMove: "run smoke tests",
		relevantFiles: ["scripts/deploy.sh"],
	};
}

const VALID_BLOCK =
	`<summary>Summary:\nwork done</summary>\n` +
	`<work_state_json>{"objective":"deploy fix","importantDetails":["db index eklendi"],"workState":{"completed":["build","smoke 4/4"],"active":[],"blocked":[]},"nextMove":"push b5324d8","relevantFiles":["scripts/deploy.sh"]}</work_state_json>`;

function providerReturning(
	text: string,
	capture?: (request: { systemPrompt?: string; messages: ConversationMessage[] }) => void,
): LLMProvider {
	return {
		completeSync: async (request: { systemPrompt?: string; messages: ConversationMessage[] }) => {
			capture?.(request);
			return text;
		},
	} as unknown as LLMProvider;
}

describe("extractWorkStateUpdate", () => {
	it("valid bloğu alan alan içeri alır", () => {
		const update = extractWorkStateUpdate(VALID_BLOCK, baseState())!;
		expect(update.nextMove).toBe("push b5324d8");
		expect(update.workState.completed).toEqual(["build", "smoke 4/4"]);
		expect(update.workState.active).toEqual([]);
		expect(update.importantDetails).toEqual(["db index eklendi"]);
	});

	it("eksik alanlar mevcut değeri korur", () => {
		const update = extractWorkStateUpdate(
			`<work_state_json>{"nextMove":"x"}</work_state_json>`,
			baseState(),
		)!;
		expect(update.nextMove).toBe("x");
		expect(update.objective).toBe("deploy fix");
		expect(update.relevantFiles).toEqual(["scripts/deploy.sh"]);
		expect(update.workState.completed).toEqual(["build"]);
	});

	it("bozuk JSON, dizi ve eksik blok null döner", () => {
		expect(
			extractWorkStateUpdate("<work_state_json>{bozuk</work_state_json>", baseState()),
		).toBeNull();
		expect(
			extractWorkStateUpdate("<work_state_json>[1,2]</work_state_json>", baseState()),
		).toBeNull();
		expect(extractWorkStateUpdate("blok yok", baseState())).toBeNull();
	});
});

describe("workStatePromptBlock", () => {
	it("mevcut durumu ve marker talimatını taşır", () => {
		const block = workStatePromptBlock(baseState());
		expect(block).toContain("deploy fix");
		expect(block).toContain("<work_state_json>");
		expect(block).toContain("conversation is authoritative");
	});

	it("boş durumda da talimat verir", () => {
		const block = workStatePromptBlock(emptyWorkState());
		expect(block).toContain("No work state recorded yet");
		expect(block).toContain("<work_state_json>");
	});
});

describe("compact + work state", () => {
	it("kalıcı durumu prompt'a koyar, güncelini callback'e verir", async () => {
		let prompt = "";
		const provider = providerReturning(`<analysis>x</analysis>\n${VALID_BLOCK}`, (request) => {
			prompt = request.messages.at(-1)?.content ?? "";
		});
		let saved: WorkState | null = null;
		const out = await compact(messages, provider, "test", {
			keepRecent: 2,
			workState: baseState(),
			onWorkStateUpdate: (update) => {
				saved = update;
			},
		});
		expect(prompt).toContain("deploy fix");
		expect(prompt).toContain("<work_state_json>");
		expect(saved).not.toBeNull();
		expect(saved!.nextMove).toBe("push b5324d8");
		const summary = out.find((m) => m.content.includes("[Earlier conversation summary]"))!;
		expect(summary.content).not.toContain("<work_state_json>");
		expect(summary.content).toContain("[Work state, refreshed]");
		expect(summary.content).toContain("push b5324d8");
	});

	it("workState verilmezse blok ve callback devre dışı kalır", async () => {
		let prompt = "";
		let called = 0;
		const provider = providerReturning("özet", (request) => {
			prompt = request.messages.at(-1)?.content ?? "";
		});
		const out = await compact(messages, provider, "test", {
			keepRecent: 2,
			onWorkStateUpdate: () => {
				called++;
			},
		});
		expect(prompt).not.toContain("<work_state_json>");
		expect(called).toBe(0);
		const summary = out.find((m) => m.content.includes("[Earlier conversation summary]"))!;
		expect(summary.content).not.toContain("[Work state, refreshed]");
	});

	it("blok yoksa kalıcı durum korunur, özet normal döner", async () => {
		let called = 0;
		const provider = providerReturning("<summary>sadece özet</summary>");
		const out = await compact(messages, provider, "test", {
			keepRecent: 2,
			workState: baseState(),
			onWorkStateUpdate: () => {
				called++;
			},
		});
		expect(called).toBe(0);
		const summary = out.find((m) => m.content.includes("[Earlier conversation summary]"))!;
		expect(summary.content).not.toContain("[Work state, refreshed]");
		expect(summary.content).toContain("sadece özet");
	});
});

describe("compactAnchored + work state", () => {
	it("çıpalı özette güncel durumu döndürür, ham JSON'u temizler", async () => {
		let prompt = "";
		const provider = providerReturning(`<analysis>x</analysis>\n${VALID_BLOCK}`, (request) => {
			prompt = request.messages.at(-1)?.content ?? "";
		});
		const result = await compactAnchored(messages, provider, "test", {
			keepRecent: 2,
			previousSummary: "önceki özet",
			workState: baseState(),
		});
		expect(prompt).toContain("önceki özet");
		expect(prompt).toContain("deploy fix");
		expect(result.workStateUpdate?.nextMove).toBe("push b5324d8");
		expect(result.summary).not.toContain("<work_state_json>");
		const summary = result.messages.find((m) => m.type === "system")!;
		expect(summary.content).toContain("[Work state, refreshed]");
		expect(summary.content).not.toContain("<work_state_json>");
	});

	it("bozuk blok güncelleme üretmez ve özete sızmaz", async () => {
		const provider = providerReturning(
			"<summary>özet</summary>\n<work_state_json>{bozuk</work_state_json>",
		);
		const result = await compactAnchored(messages, provider, "test", {
			keepRecent: 2,
			workState: baseState(),
		});
		expect(result.workStateUpdate).toBeUndefined();
		expect(result.summary).toContain("özet");
		const summary = result.messages.find((m) => m.type === "system")!;
		expect(summary.content).not.toContain("[Work state, refreshed]");
		expect(summary.content).not.toContain("<work_state_json>");
	});
});

describe("compactAndPersist + work state", () => {
	it("cwd verilince güncel iş durumunu diske yazar", async () => {
		const dir = mkdtempSync(join(tmpdir(), "workstate-compact-"));
		const session = createSession(dir, dir);
		const path = session.path;
		for (const message of messages) appendMessage(session, message);
		const persisted = readSession(session.id, dir, dir);
		const provider = providerReturning(`<summary>özet</summary>\n${VALID_BLOCK}`);
		try {
			const result = await compactAndPersist(
				persisted,
				provider,
				"test",
				{ path },
				{ thresholdTokens: 1, cwd: dir },
			);
			expect(result.compacted).toBe(true);
			expect(loadWorkState(dir).nextMove).toBe("push b5324d8");
		} finally {
			rmSync(dirname(workStatePath(dir)), { recursive: true, force: true });
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
