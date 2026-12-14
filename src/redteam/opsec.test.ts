import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	opsecConfigFromEnv,
	opsecFetch,
	opsecFetchInit,
	opsecHeaders,
	opsecMarker,
	OpsecError,
	scrubLocalArtifacts,
} from "./opsec.ts";

const noSleep = async () => {};

function env(pairs: Record<string, string | undefined>): NodeJS.ProcessEnv {
	return { ...pairs } as NodeJS.ProcessEnv;
}

const REMOTE = new URL("https://example.com/x");
const LOOPBACK = new URL("http://127.0.0.1:8080/x");

test("off by default: no proxy, no injected headers beyond caller's", async () => {
	const cfg = opsecConfigFromEnv(env({}));
	expect(cfg.enabled).toBe(false);
	const init = await opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep);
	expect((init as { proxy?: string }).proxy).toBeUndefined();
	expect(opsecMarker(cfg)).toBe("opsec:off");
});

test("enabled: proxy hop is attached to remote requests", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "127.0.0.1:9050" }));
	const init = await opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep);
	expect((init as { proxy?: string }).proxy).toBe("http://127.0.0.1:9050");
});

test("chain parsed in order, scheme normalised", () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC_PROXY: "socks5://a:1, b:2 ,https://c:3" }));
	expect(cfg.chain).toEqual(["socks5://a:1", "http://b:2", "https://c:3"]);
});

test("FAIL-CLOSED: enabled with empty chain throws instead of going direct", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1" }));
	await expect(opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep)).rejects.toBeInstanceOf(OpsecError);
});

test("loopback skips the proxy unless explicitly opted in", async () => {
	const base = env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "127.0.0.1:9050" });
	const skipped = await opsecFetchInit(LOOPBACK, { method: "GET" }, opsecConfigFromEnv(base), noSleep);
	expect((skipped as { proxy?: string }).proxy).toBeUndefined();

	const opted = await opsecFetchInit(
		LOOPBACK,
		{ method: "GET" },
		opsecConfigFromEnv({ ...base, SVELKA_OPSEC_PROXY_LOOPBACK: "1" }),
		noSleep,
	);
	expect((opted as { proxy?: string }).proxy).toBe("http://127.0.0.1:9050");
});

test("header profile is coherent and caller keys override case-insensitively", () => {
	const cfg = opsecConfigFromEnv(env({}));
	const headers = opsecHeaders(cfg, { "User-Agent": "custom/1", authorization: "Bearer t" });
	expect(headers["User-Agent"]).toBe("custom/1");
	expect(Object.keys(headers).filter((k) => k.toLowerCase() === "user-agent")).toHaveLength(1);
	expect(headers.authorization).toBe("Bearer t");
	expect(headers["sec-ch-ua-platform"]).toBe('"macOS"');
	expect(headers["sec-ch-ua"]).toContain("141");
	expect(headers["user-agent"] ?? "").toBeDefined();
});

test("no svelka tell in default headers", () => {
	const cfg = opsecConfigFromEnv(env({}));
	const serialised = JSON.stringify(opsecHeaders(cfg, undefined)).toLowerCase();
	expect(serialised.includes("svelka")).toBe(false);
	expect(serialised.includes("bun/")).toBe(false);
});

test("jitter sleeps only when enabled", async () => {
	const slept: number[] = [];
	const record = async (ms: number) => { slept.push(ms); };

	const plain = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "p:1" }));
	await opsecFetchInit(REMOTE, { method: "GET" }, plain, record);
	expect(slept).toHaveLength(0);

	const jittered = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "p:1", SVELKA_OPSEC_JITTER_MS: "50" }));
	await opsecFetchInit(REMOTE, { method: "GET" }, jittered, record);
	expect(slept).toHaveLength(1);
	expect(slept[0]!).toBeGreaterThanOrEqual(0);
	expect(slept[0]!).toBeLessThan(50);
});

test("invalid jitter falls back to zero", () => {
	expect(opsecConfigFromEnv(env({ SVELKA_OPSEC_JITTER_MS: "abc" })).jitterMs).toBe(0);
	expect(opsecConfigFromEnv(env({ SVELKA_OPSEC_JITTER_MS: "-5" })).jitterMs).toBe(0);
});

test("socks5 hop rejected with an actionable message (Bun has no socks)", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "socks5://127.0.0.1:9050" }));
	await expect(opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep)).rejects.toThrow(/HTTP CONNECT/);
});

test("scrub removes existing artifacts and keeps missing ones without throwing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "opsec-"));
	const jar = join(dir, "cookies.txt");
	await writeFile(jar, "session=1");
	const missing = join(dir, "nope.har");

	const result = await scrubLocalArtifacts(env({ CURL_COOKIE_JAR: jar, SVELKA_HAR_PATH: missing }));
	expect(result.removed).toEqual([jar]);
	expect(result.kept).toEqual([missing]);
	expect(await readFile(jar, "utf8").catch(() => "gone")).toBe("gone");
});


test("unguarded remote request warns once on stderr", async () => {
	const { resetOpsecWarnState } = await import("./opsec.ts");
	resetOpsecWarnState();
	const cfg = opsecConfigFromEnv(env({}));
	const writes: string[] = [];
	const orig = process.stderr.write;
	process.stderr.write = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
	try {
		await opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep);
		await opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep);
	} finally {
		process.stderr.write = orig;
	}
	expect(writes).toHaveLength(1);
	expect(writes[0]!).toContain("opsec: OFF");
});

test("loopback never triggers the unguarded warning", async () => {
	const { resetOpsecWarnState } = await import("./opsec.ts");
	resetOpsecWarnState();
	const cfg = opsecConfigFromEnv(env({}));
	const writes: string[] = [];
	const orig = process.stderr.write;
	process.stderr.write = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
	try {
		await opsecFetchInit(LOOPBACK, { method: "GET" }, cfg, noSleep);
	} finally {
		process.stderr.write = orig;
	}
	expect(writes).toHaveLength(0);
});

// --- transport layer -------------------------------------------------------

test("transport defaults to bun, chrome only when explicitly requested", () => {
	expect(opsecConfigFromEnv(env({})).transport).toBe("bun");
	expect(opsecConfigFromEnv(env({ SVELKA_OPSEC_TRANSPORT: "chrome" })).transport).toBe("chrome");
	expect(opsecConfigFromEnv(env({ SVELKA_OPSEC_TRANSPORT: "bogus" })).transport).toBe("bun");
});

test("socks proxies are rejected for the bun transport", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "socks5://127.0.0.1:9050" }));
	await expect(opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep)).rejects.toThrow(/socks/i);
});

test("socks proxies pass through for the chrome transport", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "socks5://127.0.0.1:9050" }));
	const init = await opsecFetchInit(REMOTE, { method: "GET" }, cfg, noSleep, true);
	expect((init as RequestInit & { proxy?: string }).proxy).toBe("socks5://127.0.0.1:9050");
});

test("chrome transport refuses manual redirects (fail-closed)", async () => {
	const cfg = opsecConfigFromEnv(env({ SVELKA_OPSEC: "1", SVELKA_OPSEC_PROXY: "http://127.0.0.1:8118", SVELKA_OPSEC_TRANSPORT: "chrome" }));
	// Dead proxy keeps the real Chrome launch out of this unit test where the
	// request path is not reached: manual check throws before any connect.
	await expect(
		opsecFetch(REMOTE, { method: "GET", redirect: "manual" }, cfg, 5_000),
	).rejects.toThrow(/manual is not supported/);
});
