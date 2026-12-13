import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLoraBridge } from "./lora.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
function setup(command = async (text: string) => ({ spoken: text, error: null as string | null, session_id: "same-session" }), available = () => true) {
	const dir = mkdtempSync(join(tmpdir(), "lora-test-"));
	const file = join(dir, "bridge.json");
	const bridge = startLoraBridge({ file, port: 0, command, available, session: () => "same-session" });
	cleanup.push(() => { bridge.stop(); rmSync(dir, { recursive: true, force: true }); });
	const { token } = JSON.parse(readFileSync(file, "utf8"));
	const send = (text: string, request_id: string) => fetch(`${bridge.url}/command`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ text, request_id }) });
	return { bridge, token, file, send };
}

test("bridge is authenticated, private, and returns the active session", async () => {
	const { bridge, token, file } = setup();
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect((await fetch(`${bridge.url}/status`)).status).toBe(401);
	expect(await (await fetch(`${bridge.url}/status`, { headers: { authorization: `Bearer ${token}` } })).json()).toMatchObject({ session_id: "same-session", busy: false });
	bridge.stop();
	expect(existsSync(file)).toBe(false);
});

test("duplicate accepted requests never execute twice; conflicting ids fail", async () => {
	let calls = 0;
	const { send } = setup(async (text) => { calls++; return { spoken: text, error: null, session_id: "same-session" }; });
	const results = await Promise.all([send("merhaba", "a"), send("merhaba", "a")]);
	for (const result of results) expect(await result.json()).toMatchObject({ spoken: "merhaba", session_id: "same-session" });
	expect(calls).toBe(1);
	expect((await send("başka", "a")).status).toBe(409);
	expect(calls).toBe(1);
});

test("busy rejects without queueing or running", async () => {
	let calls = 0;
	const { send } = setup(async (text) => { calls++; return { spoken: text, error: null, session_id: "same-session" }; }, () => false);
	expect((await send("komut", "b")).status).toBe(409);
	expect(calls).toBe(0);
});

test("stop resolves an in-flight request truthfully", async () => {
	let began!: () => void;
	const started = new Promise<void>((resolve) => { began = resolve; });
	const { bridge, send } = setup(() => { began(); return new Promise(() => {}); });
	const response = send("uzun iş", "c");
	await started;
	bridge.stop();
	expect((await (await response).json()).error).toContain("connection closed");
});

test("failure is cached instead of retrying a potentially executed action", async () => {
	let calls = 0;
	const { send } = setup(async () => { calls++; throw new Error("failed"); });
	expect((await (await send("iş", "d")).json()).error).toBeTruthy();
	expect((await (await send("iş", "d")).json()).error).toBeTruthy();
	expect(calls).toBe(1);
});
