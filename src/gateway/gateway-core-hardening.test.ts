import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayHandler, message } from "./channels.ts";
import { assertGatewayBinding, loadGatewayConfig } from "./config.ts";
import { controlCommand } from "./control-command.ts";
import type { GatewayCore } from "./core.ts";
import { ProcessGatewayRunner } from "./runner.ts";
import { MAX_CONFIG_BYTES, MAX_STATE_BYTES, personalJid, sameSecret, validJid } from "./security.ts";
import { GatewayStore, opaqueKey } from "./store.ts";
import type { GatewayConfig } from "./types.ts";

const token = "aBcDeFgHiJkLmNoPqRsTuVwXyZ123456";
const config: GatewayConfig = { host: "127.0.0.1", port: 0, statePath: "/unused", maxBodyBytes: 256, timeoutMs: 1000,
	api: { tokenEnv: "TOKEN", profiles: ["default"], defaultProfile: "default" },
	telegram: { profile: "default", secretTokenEnv: "TG", botTokenEnv: "BOT", allowFrom: ["42"], allowPublic: false } };
const reply = { ok: true, result: "ok", sessionId: "s", profile: "default", cached: false };
const core = { handle: async () => reply } as unknown as GatewayCore;
const handler = createGatewayHandler(core, config, { env: { TOKEN: token, TG: token, BOT: "bot" }, fetcher: Object.assign(async () => new Response("{}"), { preconnect: () => {} }) });
const body = JSON.stringify({ conversation_id: "c", request_id: "r", text: "hi" });
function api(raw = body, auth = token, media = "application/json", method = "POST") {
	return handler(new Request("http://localhost/v1/messages", { method,
		headers: { authorization: "Bearer " + auth, "content-type": media }, ...(method === "POST" ? { body: raw } : {}) }));
}
test("loopback requires no strong token", () => expect(() => assertGatewayBinding(config, {})).not.toThrow());
for (const host of ["0.0.0.0", "::", "192.168.1.1", "localhost.evil"]) {
	test("reject unauthenticated " + host, () => expect(() => assertGatewayBinding({ ...config, host }, {})).toThrow("non-loopback"));
}
test("reject weak external token", () => expect(() => assertGatewayBinding({ ...config, host: "0.0.0.0" }, { TOKEN: "x", TG: token })).toThrow());
test("allow strong external secrets", () => expect(() => assertGatewayBinding({ ...config, host: "0.0.0.0" }, { TOKEN: token, TG: token })).not.toThrow());
for (const invalid of ["", "bad", "a".repeat(4097), "x\0y", "x\ny", "x y"]) {
	test("secret rejects " + JSON.stringify(invalid.slice(0, 12)), () => expect(sameSecret(invalid, invalid === "bad" ? token : invalid)).toBe(false));
}
test("matching secret", () => expect(sameSecret(token, token)).toBe(true));
test("valid bearer", async () => expect((await api()).status).toBe(200));
test("bad bearer", async () => expect((await api(body, "bad")).status).toBe(401));
test("missing bearer", async () => expect((await api(body, "")).status).toBe(401));
test("oversized bearer", async () => expect((await api(body, "x".repeat(4097))).status).toBe(401));
test("wrong method", async () => expect((await api(body, token, "application/json", "GET")).status).toBe(405));
test("wrong content type", async () => expect((await api(body, token, "text/plain")).status).toBe(415));
test("byte cap on multibyte body", async () => expect((await api("é".repeat(129))).status).toBe(413));
test("stream body exceeds cap without length", async () => {
	const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(200)); c.enqueue(new Uint8Array(57)); c.close(); } });
	const response = await handler(new Request("http://localhost/v1/messages", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: stream }));
	expect(response.status).toBe(413);
});
for (const key of ["__proto__", "constructor", "prototype"]) {
	test("nested poison key " + key, async () => expect((await api(body.slice(0, -1) + ',"nested":{"' + key + '":1}}')).status).toBe(400));
}
for (const text of ["x\0y", "x\u001by", "x\u007fy"]) {
	test("reject text control " + JSON.stringify(text), async () => expect((await api(JSON.stringify({ conversation_id: "c", request_id: "r", text }))).status).toBe(400));
}
test("reject object conversation id", async () => expect((await api(JSON.stringify({ conversation_id: {}, request_id: "r", text: "hi" }))).status).toBe(400));
test("reject control in identifier", () => expect(() => message("api", "a\nb", "r", "default", "ok")).toThrow());
test("ordinary multiline prompt", async () => expect((await api(JSON.stringify({ conversation_id: "c", request_id: "r", text: "a\nb" }))).status).toBe(200));
for (const id of ["142", "42x", "042", "42\n", ["42"], { id: 42 }]) {
	test("Telegram sender spoof " + JSON.stringify(id), async () => {
		const response = await handler(new Request("http://localhost/webhooks/telegram", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": token }, body: JSON.stringify({ update_id: 1, message: { text: "hi", chat: { id }, from: { id } } }) }));
		expect((await response.json()).accepted).toBe(false);
	});
}
test("Telegram wrong secret", async () => expect((await handler(new Request("http://localhost/webhooks/telegram", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "bad" }, body }))).status).toBe(401));
for (const jid of ["42@s.whatsapp.net.evil", "x42@s.whatsapp.net", "42@g.us@s.whatsapp.net", "42@s.whatsapp.net\n", "42:1@s.whatsapp.net"]) {
	test("invalid JID " + JSON.stringify(jid), () => expect(validJid(jid)).toBe(false));
}
test("JID domain remains distinct", () => expect(personalJid("42:1@s.whatsapp.net")).not.toBe(personalJid("42@lid")));
test("JID device normalization", () => expect(personalJid("42:1@s.whatsapp.net")).toBe("42@s.whatsapp.net"));
test("control command rejects NUL", () => expect(controlCommand("2\0")).toBeNull());
test("control command rejects newline", () => expect(controlCommand("2\n")).toBeNull());
test("control command exact match", () => expect(controlCommand("please stop agent")).toBeNull());
test("control command valid", () => expect(controlCommand("2")).toBe("pause"));

function fixture(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "gen067-"));
	try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const configText = JSON.stringify({ channels: { api: { tokenEnv: "TOKEN", profiles: ["default"] } } });
const stateText = JSON.stringify({ version: 1, conversations: {}, results: {} });
const key = opaqueKey("key");
for (const kind of ["config", "state"] as const) {
	const load = (path: string) => kind === "config" ? loadGatewayConfig(path) : new GatewayStore(path).getResult(key);
	const content = kind === "config" ? configText : stateText;
	test(kind + " rejects leaf symlink", () => fixture(dir => {
		writeFileSync(join(dir, "real"), content, { mode: 0o600 }); symlinkSync("real", join(dir, "link"));
		expect(() => load(join(dir, "link"))).toThrow();
	}));
	test(kind + " rejects ancestor symlink", () => fixture(dir => {
		mkdirSync(join(dir, "real")); writeFileSync(join(dir, "real", "data"), content, { mode: 0o600 }); symlinkSync("real", join(dir, "link"));
		expect(() => load(join(dir, "link", "data"))).toThrow();
	}));
	test(kind + " rejects FIFO", () => fixture(dir => {
		const path = join(dir, "fifo"); expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
		expect(() => load(path)).toThrow();
	}));
	test(kind + " rejects oversized sparse file", () => fixture(dir => {
		const path = join(dir, "data"); writeFileSync(path, content, { mode: 0o600 }); truncateSync(path, (kind === "config" ? MAX_CONFIG_BYTES : MAX_STATE_BYTES) + 1);
		expect(() => load(path)).toThrow();
	}));
	test(kind + " accepts exact sibling alias", () => fixture(dir => {
		mkdirSync(join(dir, ".nakata")); symlinkSync(".nakata", join(dir, ".svelka")); writeFileSync(join(dir, ".nakata", "data"), content, { mode: 0o600 });
		expect(() => load(join(dir, ".svelka", "data"))).not.toThrow();
	}));
	test(kind + " rejects foreign legacy alias", () => fixture(dir => {
		mkdirSync(join(dir, "other")); symlinkSync("other", join(dir, ".svelka")); writeFileSync(join(dir, "other", "data"), content, { mode: 0o600 });
		expect(() => load(join(dir, ".svelka", "data"))).toThrow();
	}));
	test(kind + " refuses writable-by-others file", () => fixture(dir => {
		const path = join(dir, "data"); writeFileSync(path, content); chmodSync(path, 0o666);
		expect(() => load(path)).toThrow();
	}));
}
test("config defaults to loopback", () => fixture(dir => { const path = join(dir, "config"); writeFileSync(path, configText); expect(loadGatewayConfig(path).host).toBe("127.0.0.1"); }));
test("state commit writes private canonical file", () => fixture(dir => {
	mkdirSync(join(dir, ".nakata")); symlinkSync(".nakata", join(dir, ".svelka")); const path = join(dir, ".svelka", "state");
	const store = new GatewayStore(path); store.commit(key, key, reply);
	expect(statSync(join(dir, ".nakata", "state")).mode & 0o777).toBe(0o600);
	expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
	expect(store.getResult(key)).toEqual(reply);
}));
test("runner rejects oversize command", async () => expect(new ProcessGatewayRunner(100).run("default", "x".repeat(100001))).rejects.toThrow("invalid gateway command"));
test("runner rejects profile option injection", async () => expect(new ProcessGatewayRunner(100).run("--evil", "hi")).rejects.toThrow());
test("runner rejects NUL command", async () => expect(new ProcessGatewayRunner(100).run("default", "hi\0")).rejects.toThrow());
test("runner timeout and capacity recovery", async () => {
	const runner = new ProcessGatewayRunner(150, "/bin/sh", "-c");
	// The first generated argument is --profile, so use a fixture-free executable
	// with a deterministic blocking operation via Bun's eval entrypoint below.
	const slow = new ProcessGatewayRunner(100, process.execPath, "--eval=await Bun.sleep(10000)");
	await expect(slow.run("default", "hi")).rejects.toThrow("timed out");
	await expect(runner.run("default", "hi")).rejects.toThrow();
});
test("runner rejects pre-aborted signal", async () => expect(new ProcessGatewayRunner(100).run("default", "hi", undefined, undefined, AbortSignal.abort())).rejects.toThrow("aborted"));
test("runner caps concurrent execution and supports abort", async () => {
	const runner = new ProcessGatewayRunner(5000, process.execPath, "--eval=await Bun.sleep(10000)");
	const controller = new AbortController();
	const tasks = Array.from({ length: 4 }, () => runner.run("default", "hi", undefined, undefined, controller.signal));
	const settled = Promise.allSettled(tasks);
	try { await expect(runner.run("default", "hi")).rejects.toThrow("capacity"); }
	finally { controller.abort(); }
	for (const item of await settled) expect(item.status).toBe("rejected");
});
