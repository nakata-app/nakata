import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ensureMnemonicsDaemon, resetMnemonicsDaemonCacheForTests } from "./mnemonics-daemon.ts";
import type { FetchLike } from "./mnemonics-turn.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREV_URL = process.env.SVELKA_MNEMONICS_URL;
const PREV_CMD = process.env.SVELKA_MNEMONICS_COMMAND;
const PREV_ENABLED = process.env.SVELKA_MEMORY_PER_TURN;
const PREV_PATH = process.env.MNEMONICS_PATH;
let startupHome: string;

beforeEach(() => {
	resetMnemonicsDaemonCacheForTests();
	startupHome = mkdtempSync(join(tmpdir(), "mnemonics-startup-"));
	process.env.MNEMONICS_PATH = join(startupHome, "memory");
	delete process.env.SVELKA_MNEMONICS_URL;
	delete process.env.SVELKA_MNEMONICS_COMMAND;
	delete process.env.SVELKA_MEMORY_PER_TURN;
});

afterEach(() => {
	rmSync(startupHome, { recursive: true, force: true });
	if (PREV_PATH === undefined) delete process.env.MNEMONICS_PATH;
	else process.env.MNEMONICS_PATH = PREV_PATH;
	if (PREV_URL === undefined) delete process.env.SVELKA_MNEMONICS_URL;
	else process.env.SVELKA_MNEMONICS_URL = PREV_URL;
	if (PREV_CMD === undefined) delete process.env.SVELKA_MNEMONICS_COMMAND;
	else process.env.SVELKA_MNEMONICS_COMMAND = PREV_CMD;
	if (PREV_ENABLED === undefined) delete process.env.SVELKA_MEMORY_PER_TURN;
	else process.env.SVELKA_MEMORY_PER_TURN = PREV_ENABLED;
});

describe("ensureMnemonicsDaemon", () => {
	it("does not reuse or warm a healthy implicit endpoint owned by another data path", async () => {
		const dir = join(startupHome, ".svelka", "locks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mnemonics-startup-7810.json"), JSON.stringify({ pid: process.pid, dataPath: "/other/store" }));
		const calls: string[] = [];
		const result = await ensureMnemonicsDaemon({ startupHome,
			findExecutableImpl: () => "/fixture/mnemonics",
			fetchImpl: async input => { calls.push(String(input)); return new Response("{}"); },
		});
		expect(result?.ready).toBe(false);
		expect(process.env.SVELKA_MNEMONICS_URL).toBeUndefined();
		expect(calls).toEqual(["http://127.0.0.1:7810/health"]);
	});
	it("does not trust an unowned implicit health response", async () => {
		const result = await ensureMnemonicsDaemon({ startupHome,
			findExecutableImpl: () => null,
			fetchImpl: async () => new Response("{}"),
		});
		expect(result?.ready).toBe(false);
		expect(process.env.SVELKA_MNEMONICS_URL).toBeUndefined();
	});
	it("rechecks its own published URL instead of treating it as an operator override", async () => {
		let calls = 0;
		await ensureMnemonicsDaemon({ startupHome,
			findExecutableImpl: () => "/fixture/mnemonics",
			fetchImpl: async () => new Response("{}", { status: ++calls === 1 ? 503 : 200 }),
			spawnImpl: () => ({ pid: process.pid, unref() {} }),
		});
		expect(process.env.SVELKA_MNEMONICS_URL).toBe("http://127.0.0.1:7810");
		process.env.MNEMONICS_PATH = join(startupHome, "different-memory");
		const second = await ensureMnemonicsDaemon({ startupHome, fetchImpl: async () => new Response("{}") });
		expect(second?.ready).toBe(false);
		expect(process.env.SVELKA_MNEMONICS_URL).toBeUndefined();
	});
	it("removes its startup claim after an asynchronous spawn failure", async () => {
		let onError: (() => void) | undefined;
		let calls = 0;
		await ensureMnemonicsDaemon({ startupHome,
			fetchImpl: async () => new Response("{}", { status: ++calls === 1 ? 503 : 200 }),
			findExecutableImpl: () => "/fixture/mnemonics",
			spawnImpl: () => ({ unref() {}, once(_event: string, listener: () => void) { onError = listener; } }),
		});
		expect(onError).toBeFunction();
		onError?.();
		expect(existsSync(join(startupHome, ".svelka/locks/mnemonics-startup-7810.json"))).toBe(false);
	});

	it("recovers only the ownership of a process known to have exited", async () => {
		const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
		await child.exited;
		const dir = join(startupHome, ".svelka", "locks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mnemonics-startup-7810.json"), JSON.stringify({ pid: child.pid }));
		let calls = 0;
		let starts = 0;
		const result = await ensureMnemonicsDaemon({ startupHome,
			fetchImpl: async () => new Response("{}", { status: ++calls === 1 ? 503 : 200 }),
			findExecutableImpl: () => "/fixture/mnemonics",
			spawnImpl: () => { starts++; return { unref() {} }; },
		});
		expect(starts).toBe(1);
		expect(result?.ready).toBe(true);
	});
	it("serializes startup across real peer processes without spawning a daemon", async () => {
		const module = new URL("./mnemonics-daemon.ts", import.meta.url).pathname;
		const spawnedFile = join(startupHome, "spawned");
		const release = join(startupHome, "release");
		const script = `
			import { ensureMnemonicsDaemon } from ${JSON.stringify(module)};
			import { appendFileSync, existsSync, writeFileSync } from "node:fs";
			delete process.env.SVELKA_MNEMONICS_URL;
			delete process.env.SVELKA_MEMORY_PER_TURN;
			let healthCalls = 0;
			const result = await ensureMnemonicsDaemon({
				startupHome: ${JSON.stringify(startupHome)}, startupBudgetMs: 0,
				findExecutableImpl: () => "/fixture/mnemonics",
				fetchImpl: async () => new Response("{}", { status: ++healthCalls === 1 ? 503 : 200 }),
				spawnImpl: () => { appendFileSync(${JSON.stringify(spawnedFile)}, "spawn\\n"); return { pid: process.pid, unref() {} }; },
			});
			console.log(JSON.stringify(result));
			writeFileSync(${JSON.stringify(startupHome)} + "/ready-" + process.pid, "ready");
			while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(5);
		`;
		const children = [0, 1].map(() => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }));
		try {
			const deadline = Date.now() + 2_000;
			while (!children.every(child => existsSync(join(startupHome, `ready-${child.pid}`))) && Date.now() < deadline) await Bun.sleep(5);
			expect(children.every(child => existsSync(join(startupHome, `ready-${child.pid}`)))).toBe(true);
			expect(existsSync(spawnedFile)).toBe(true);
			expect(readFileSync(spawnedFile, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			writeFileSync(release, "release");
			await Promise.all(children.map(child => child.exited));
		}
	});

	it("refuses malformed startup ownership rather than replacing an unknown process", async () => {
		const dir = join(startupHome, ".svelka", "locks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mnemonics-startup-7810.json"), "broken");
		let starts = 0;
		const result = await ensureMnemonicsDaemon({ startupHome,
			fetchImpl: async () => new Response("{}", { status: 503 }),
			findExecutableImpl: () => "/fixture/mnemonics",
			spawnImpl: () => { starts++; return { unref() {} }; },
			startupBudgetMs: 0,
		});
		expect(starts).toBe(0);
		expect(result?.ready).toBe(false);
	});
	it("reuses a healthy daemon and starts warmup without spawning", async () => {
		const dir = join(startupHome, ".svelka", "locks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mnemonics-startup-7810.json"), JSON.stringify({ pid: process.pid, dataPath: process.env.MNEMONICS_PATH }));
		const urls: string[] = [];
		const fetchImpl: FetchLike = async (input) => {
			urls.push(String(input));
			return new Response("{}", { status: 200 });
		};
		let spawned = false;

		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl,
			spawnImpl: () => {
				spawned = true;
				return { unref() {} };
			},
		});
		await Promise.resolve();

		expect(result).toEqual({
			url: "http://127.0.0.1:7810",
			started: false,
			ready: true,
		});
		expect(spawned).toBe(false);
		expect(urls[0]).toEndWith("/health");
		expect(urls).toContain("http://127.0.0.1:7810/warmup");
	});


	it("starts a local daemon when health is initially down", async () => {
		let healthCalls = 0;
		const fetchImpl: FetchLike = async (input) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				healthCalls++;
				return new Response("{}", { status: healthCalls >= 2 ? 200 : 503 });
			}
			return new Response("{}", { status: 200 });
		};
		const spawns: Array<{ command: string; args: string[] }> = [];

		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl,
			findExecutableImpl: () => "/usr/local/bin/mnemonics",
			spawnImpl: (command, args) => {
				spawns.push({ command, args });
				return { unref() {} };
			},
			sleepImpl: async () => {},
			startupBudgetMs: 0,
		});

		expect(result?.started).toBe(true);
		expect(result?.ready).toBe(true);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].command).toBe("/usr/local/bin/mnemonics");
		expect(spawns[0].args.slice(0, 3)).toEqual(["serve", "--port", "7810"]);
		expect(process.env.SVELKA_MNEMONICS_URL).toBe("http://127.0.0.1:7810");
	});

	it("disables implicit memory cleanly when no executable exists", async () => {
		const fetchImpl: FetchLike = async () => new Response("{}", { status: 503 });
		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl,
			findExecutableImpl: () => null,
		});

		expect(result).toBeNull();
		expect(process.env.SVELKA_MNEMONICS_URL).toBeUndefined();
	});

	it("never replaces an explicit unhealthy endpoint with a local daemon", async () => {
		process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:9009";
		let spawned = false;
		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl: async () => new Response("{}", { status: 503 }),
			findExecutableImpl: () => "/bin/mnemonics",
			spawnImpl: () => {
				spawned = true;
				return { unref() {} };
			},
		});

		expect(result).toEqual({
			url: "http://127.0.0.1:9009",
			started: false,
			ready: false,
		});
		expect(spawned).toBe(false);
	});

	it("respects SVELKA_MEMORY_PER_TURN=0", async () => {
		process.env.SVELKA_MEMORY_PER_TURN = "0";
		let called = false;
		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl: async () => {
				called = true;
				return new Response("{}", { status: 200 });
			},
		});
		expect(result).toBeNull();
		expect(called).toBe(false);
	});
});

describe("implicit daemon URL publication", () => {
	it("does not advertise localhost before health when no executable exists", async () => {
		let urlDuringHealth: string | undefined;
		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl: async () => {
				urlDuringHealth = process.env.SVELKA_MNEMONICS_URL;
				return new Response("{}", { status: 503 });
			},
			findExecutableImpl: () => null,
		});

		expect(urlDuringHealth).toBeUndefined();
		expect(result).toBeNull();
		expect(process.env.SVELKA_MNEMONICS_URL).toBeUndefined();
	});

	it("publishes localhost only after recording its startup data path", async () => {
		let urlDuringFirstHealth: string | undefined;
		let healthCalls = 0;
		const result = await ensureMnemonicsDaemon({
			startupHome,
			fetchImpl: async (input) => {
				if (String(input).endsWith("/health")) {
					if (healthCalls === 0) urlDuringFirstHealth = process.env.SVELKA_MNEMONICS_URL;
					healthCalls++;
					return new Response("{}", {
						status: healthCalls >= 2 ? 200 : 503,
					});
				}
				return new Response("{}", { status: 200 });
			},
			findExecutableImpl: () => "/usr/local/bin/mnemonics",
			spawnImpl: () => ({ unref() {} }),
			sleepImpl: async () => {},
			startupBudgetMs: 0,
		});

		expect(urlDuringFirstHealth).toBeUndefined();
		expect(process.env.SVELKA_MNEMONICS_URL).toBe("http://127.0.0.1:7810");
		expect(result?.started).toBe(true);
	});

	it("caches positive /health and deduplicates /warmup per running PID/endpoint", async () => {
		const dir = join(startupHome, ".svelka", "locks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "mnemonics-startup-7810.json"),
			JSON.stringify({ pid: process.pid, dataPath: process.env.MNEMONICS_PATH }),
		);
		let healthCalls = 0;
		let warmupCalls = 0;
		const fetchImpl: FetchLike = async (input) => {
			const u = String(input);
			if (u.endsWith("/health")) healthCalls++;
			if (u.endsWith("/warmup")) warmupCalls++;
			return new Response("{}", { status: 200 });
		};
		for (let i = 0; i < 10; i++) {
			const res = await ensureMnemonicsDaemon({
				startupHome,
				fetchImpl,
				findExecutableImpl: () => "/fixture/mnemonics",
			});
			expect(res?.ready).toBe(true);
		}
		expect(healthCalls).toBe(1);
		expect(warmupCalls).toBe(1);
	});

	it("applies negative backoff on hung explicit URL without repeated 200ms stalls", async () => {
		process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:7899";
		let healthCalls = 0;
		const fetchImpl: FetchLike = async (_input, init) => {
			healthCalls++;
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		};
		const first = await ensureMnemonicsDaemon({ startupHome, fetchImpl });
		expect(first).toEqual({ url: "http://127.0.0.1:7899", started: false, ready: false });
		const t0 = performance.now();
		for (let i = 0; i < 5; i++) {
			const next = await ensureMnemonicsDaemon({ startupHome, fetchImpl });
			expect(next).toEqual({ url: "http://127.0.0.1:7899", started: false, ready: false });
		}
		const fastMs = performance.now() - t0;
		expect(healthCalls).toBe(1);
		expect(fastMs).toBeLessThan(20);
	});
});
