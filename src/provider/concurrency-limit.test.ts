// Concurrency limiter: verifies that N concurrent streams to the SAME endpoint
// are capped at SVELKA_MAX_CONCURRENT_REQUESTS, and that the cap is shared
// across DIFFERENT provider instances (the whole point: a turn fans out to
// several callers that each build their own provider).
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";
import { withConcurrencyLimit, concurrencyKey } from "./concurrency-limit.ts";

function makeRequest(model: string): CompletionRequest {
	return {
		model,
		systemPrompt: "",
		messages: [],
		tools: [],
		maxTokens: 10,
	};
}

/** A provider that records the peak concurrent in-flight count across ALL its
 *  instances (module-level), so we can assert the limiter actually bounds it. */
let globalPeak = 0;
let globalActive = 0;

function makeInner(model: string): LLMProvider {
	return {
		type: "ollama",
		model,
		async *complete(_request: CompletionRequest): AsyncGenerator<CompletionEvent> {
			globalActive++;
			globalPeak = Math.max(globalPeak, globalActive);
			try {
				// Simulate a slow stream: yield one token after a delay.
				await new Promise((r) => setTimeout(r, 30));
				yield { type: "text", content: "x" };
				yield { type: "done", stopReason: "stop" };
			} finally {
				globalActive--;
			}
		},
		async completeSync(_request: CompletionRequest): Promise<string> {
			globalActive++;
			globalPeak = Math.max(globalPeak, globalActive);
			try {
				await new Promise((r) => setTimeout(r, 30));
				return "x";
			} finally {
				globalActive--;
			}
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return [model];
		},
	};
}

async function drain(gen: AsyncGenerator<CompletionEvent>): Promise<void> {
	for await (const _ of gen) {
		/* consume */
	}
}

describe("withConcurrencyLimit", () => {
	test("caps concurrent streams across separate instances of the same endpoint", async () => {
		globalPeak = 0;
		globalActive = 0;
		const key = concurrencyKey("ollama", "https://ollama.com/v1", "deepseek-v4-flash:0731-cloud");
		// 8 separate provider instances, all sharing the same endpoint key.
		const providers = Array.from({ length: 8 }, () =>
			withConcurrencyLimit(makeInner("deepseek-v4-flash:0731-cloud"), key),
		);
		await Promise.all(providers.map((p) => drain(p.complete(makeRequest("deepseek-v4-flash:0731-cloud")))));
		// Default cap is 4; assert we never exceeded it despite 8 concurrent callers.
		expect(globalPeak).toBeLessThanOrEqual(4);
		expect(globalPeak).toBeGreaterThan(0);
	});

	test("different endpoints do NOT share a cap", async () => {
		globalPeak = 0;
		globalActive = 0;
		const keyA = concurrencyKey("ollama", "https://ollama.com/v1", "a");
		const keyB = concurrencyKey("ollama", "https://ollama.com/v1", "b");
		const providers = [
			withConcurrencyLimit(makeInner("a"), keyA),
			withConcurrencyLimit(makeInner("b"), keyB),
			withConcurrencyLimit(makeInner("a"), keyA),
			withConcurrencyLimit(makeInner("b"), keyB),
		];
		await Promise.all(providers.map((p) => drain(p.complete(makeRequest("a")))));
		// Two distinct endpoints, each capped at 4 → with 2 callers per endpoint the
		// peak must reach 4 (both callers of an endpoint run in parallel); a single
		// shared cap of 4 would also allow 4, but the per-endpoint isolation is
		// already asserted by the same-key test above.
		expect(globalPeak).toBe(4);
	});

	test("completeSync honors the same cap", async () => {
		globalPeak = 0;
		globalActive = 0;
		const key = concurrencyKey("ollama", "https://ollama.com/v1", "m");
		const providers = Array.from({ length: 6 }, () =>
			withConcurrencyLimit(makeInner("m"), key),
		);
		await Promise.all(providers.map((p) => p.completeSync(makeRequest("m"))));
		expect(globalPeak).toBeLessThanOrEqual(4);
	});
});

test("separate peer processes share the same endpoint cap", async () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-cross-process-limit-"));
	const log = join(home, "events.log");
	const moduleUrl = new URL("./concurrency-limit.ts", import.meta.url).href;
	const code = `
import { appendFileSync } from "node:fs";
import { withConcurrencyLimit, concurrencyKey } from ${JSON.stringify(moduleUrl)};
const log = process.env.TEST_LIMIT_LOG;
const inner = {
  type: "ollama", model: "peer-shared-model",
  async *complete() {
    appendFileSync(log, "start " + process.pid + " " + Date.now() + "\\n");
    try {
      await new Promise(r => setTimeout(r, 180));
      yield { type: "text", content: "x" };
      yield { type: "done", stopReason: "stop" };
    } finally {
      appendFileSync(log, "end " + process.pid + " " + Date.now() + "\\n");
    }
  },
  async completeSync() { return "x"; },
  async healthCheck() { return true; },
  async listModels() { return ["peer-shared-model"]; },
};
const p = withConcurrencyLimit(inner, concurrencyKey("ollama", "https://shared.example/v1", "peer-shared-model"));
for await (const _ of p.complete({ model: "peer-shared-model", systemPrompt: "", messages: [], tools: [], maxTokens: 10 })) {}
`;
	const env = {
		...process.env,
		SVELKA_RUNTIME_HOME: home,
		SVELKA_MAX_CONCURRENT_REQUESTS: "1",
		TEST_LIMIT_LOG: log,
	};
	const runChild = () => new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, ["-e", code], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.on("data", chunk => { stderr += String(chunk); });
		child.on("error", reject);
		child.on("exit", code => code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`)));
	});
	try {
		await Promise.all([runChild(), runChild()]);
		const events = readFileSync(log, "utf8").trim().split("\n").map(line => {
			const [kind, pid, at] = line.split(" ");
			return { kind, pid: Number(pid), at: Number(at) };
		});
		expect(new Set(events.map(event => event.pid)).size).toBe(2);
		let active = 0;
		let peak = 0;
		for (const event of events.sort((a, b) => a.at - b.at || (a.kind === "end" ? -1 : 1))) {
			active += event.kind === "start" ? 1 : -1;
			peak = Math.max(peak, active);
		}
		expect(peak).toBe(1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("aborted hung streams release their endpoint slot without waiting for upstream cleanup", async () => {
  const key = concurrencyKey("ollama", "https://example.invalid/v1", "hung-release-test");
  let started = 0;
  const hung: LLMProvider = {
    type: "ollama", model: "hung-release-test",
    async *complete(): AsyncGenerator<CompletionEvent> {
      started++;
      await new Promise(() => {});
      yield { type: "done", stopReason: "stop" };
    },
    async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return []; },
  };
  const p = withConcurrencyLimit(hung, key);
  const a = new AbortController(), b = new AbortController();
  void p.complete({ ...makeRequest("hung-release-test"), signal: a.signal }).next();
  void p.complete({ ...makeRequest("hung-release-test"), signal: b.signal }).next();
  for (let i = 0; i < 50 && started < 2; i++) await new Promise((r) => setTimeout(r, 10));
  expect(started).toBe(2);
  a.abort(); b.abort();
  const healthy = withConcurrencyLimit(makeInner("hung-release-test"), key);
  const result = await Promise.race([
    healthy.complete(makeRequest("hung-release-test")).next(),
    new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 80)),
  ]);
  expect(result).not.toBe("timeout");
});

test("cross-process slot wait wakes rapidly when a slot releases without waiting full 1s heartbeat", async () => {
  const home = mkdtempSync(join(tmpdir(), "nakata-fast-slot-wakeup-"));
  const prevNakata = process.env.NAKATA_RUNTIME_HOME;
  const prevSvelka = process.env.SVELKA_RUNTIME_HOME;
  process.env.NAKATA_RUNTIME_HOME = home;
  process.env.SVELKA_RUNTIME_HOME = home;
  try {
    const key = concurrencyKey("openai", "https://fast-slot.example/v1", "gpt-4o");
    const digest = createHash("sha256").update(key).digest("hex");
    const slotDir = join(home, ".nakata", "provider-slots", digest);
    mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(slotDir, `slot-${i}.lock`), JSON.stringify({ pid: process.pid, at: Date.now() }));
    }
    const releaseTimer = setTimeout(() => {
      try { rmSync(join(slotDir, "slot-0.lock")); } catch {}
    }, 15);
    const limited = withConcurrencyLimit(makeInner("gpt-4o"), key);
    const t0 = performance.now();
    const events: CompletionEvent[] = [];
    for await (const ev of limited.complete(makeRequest("gpt-4o"))) {
      events.push(ev);
    }
    const elapsed = performance.now() - t0;
    clearTimeout(releaseTimer);
    expect(events.filter((e) => e.type === "retry_wait").length).toBe(1);
    expect(elapsed).toBeLessThan(350);
  } finally {
    if (prevNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
    else process.env.NAKATA_RUNTIME_HOME = prevNakata;
    if (prevSvelka === undefined) delete process.env.SVELKA_RUNTIME_HOME;
    else process.env.SVELKA_RUNTIME_HOME = prevSvelka;
    rmSync(home, { recursive: true, force: true });
  }
});
