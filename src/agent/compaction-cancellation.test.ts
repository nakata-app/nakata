import { expect, test } from "bun:test";
import { compact } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const messages: ConversationMessage[] = Array.from({ length: 10 }, (_, i) => ({
	type: i % 2 ? "assistant" : "user", content: `mesaj ${i}`,
}));

for (const summarize of [compact, compactAnchored]) {
	test(`${summarize.name}: iptal edilmiş geçmiş için model çağırmaz`, async () => {
		const ac = new AbortController(); ac.abort();
		let calls = 0;
		const provider = { completeSync: async () => { calls++; return "özet"; } } as unknown as LLMProvider;
		await expect(summarize(messages, provider, "test", { keepRecent: 2, signal: ac.signal })).rejects.toThrow();
		expect(calls).toBe(0);
	});

	test(`${summarize.name}: iptali sağlayıcıya iletir ve geç özeti reddeder`, async () => {
		const ac = new AbortController();
		let received: AbortSignal | undefined;
		const provider = { completeSync: async (request: { signal?: AbortSignal }) => {
			received = request.signal; ac.abort(); return "geç özet";
		} } as unknown as LLMProvider;
		await expect(summarize(messages, provider, "test", { keepRecent: 2, signal: ac.signal })).rejects.toThrow();
		expect(received).toBe(ac.signal);
	});

	test(`${summarize.name}: iptali yok sayan özet sağlayıcısını beklemeyi bırakır`, async () => {
		const ac = new AbortController();
		let started!: () => void;
		let rejectProvider!: (error: Error) => void;
		const requested = new Promise<void>(resolve => { started = resolve; });
		const provider = { completeSync: () => {
			started();
			return new Promise<string>((_resolve, reject) => { rejectProvider = reject; });
		} } as unknown as LLMProvider;
		const result = summarize(messages, provider, "test", { keepRecent: 2, signal: ac.signal })
			.then(() => "completed", error => (error as Error).name);
		await requested;
		ac.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome = await Promise.race([result, new Promise<string>(resolve => {
			timer = setTimeout(() => resolve("still waiting"), 100);
		})]);
		clearTimeout(timer);
		// The detached provider may fail later; the rejection must remain observed.
		rejectProvider(new Error("late provider rejection"));
		await Promise.resolve();
		expect(outcome).toBe("AbortError");
	});
}

test("iptal edilen kalıcı sıkıştırma geçmişi ve önceki özeti değiştirmez", async () => {
	const { compactAndPersist } = await import("./query.ts");
	const dir = mkdtempSync(join(tmpdir(), "compaction-abort-"));
	const path = join(dir, "session.jsonl");
	const summaryPath = join(dir, "session.summary.json");
	const transcript = messages.map(message => JSON.stringify(message)).join("\n") + "\n";
	const previousSummary = JSON.stringify({ summary: "önceki özet" });
	writeFileSync(path, transcript);
	writeFileSync(summaryPath, previousSummary);
	const ac = new AbortController();
	let received: AbortSignal | undefined;
	const provider = { completeSync: async (request: { signal?: AbortSignal }) => {
		received = request.signal; ac.abort(); return "geç özet";
	} } as unknown as LLMProvider;
	try {
		await expect(compactAndPersist(messages, provider, "test", { path }, {
			thresholdTokens: 1, signal: ac.signal,
		})).rejects.toThrow();
		expect(received).toBe(ac.signal);
		expect(readFileSync(path, "utf8")).toBe(transcript);
		expect(readFileSync(summaryPath, "utf8")).toBe(previousSummary);
		expect(readdirSync(dir).sort()).toEqual(["session.jsonl", "session.summary.json"]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
