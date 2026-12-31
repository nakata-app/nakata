import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_BUFFER_BYTES,
	MAX_INSTRUCTIONS_CHARS,
	McpClient,
	resolveMcpTimeoutMs,
	sanitizeMcpInstructions,
} from "./client.ts";
import type { McpServerConfig } from "./types.ts";

let tempDirs: string[] = [];
let activeClients: McpClient[] = [];
let trackedPids: number[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeScriptServer(name: string, scriptBody: string): { config: McpServerConfig; dir: string } {
	const dir = makeTempDir(`mcp-hardening-${name}-`);
	const scriptPath = join(dir, "server.ts");
	writeFileSync(scriptPath, scriptBody, "utf-8");
	return {
		dir,
		config: {
			name,
			command: process.execPath,
			args: [scriptPath],
			env: {},
		},
	};
}

function trackClient(client: McpClient): McpClient {
	activeClients.push(client);
	return client;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function captureError(promise: Promise<unknown>): Promise<Error | null> {
	return promise.then(
		() => null,
		(err: unknown) => (err instanceof Error ? err : new Error(String(err))),
	);
}

function spawnedPid(client: McpClient): number {
	const pid = (client as unknown as { proc: { pid?: number } | null }).proc?.pid;
	if (typeof pid !== "number" || pid <= 0) {
		throw new Error("Expected McpClient to have a spawned child pid");
	}
	trackedPids.push(pid);
	return pid;
}

async function waitForPidExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await Bun.sleep(20);
	}
	return !isPidAlive(pid);
}

afterEach(() => {
	for (const client of activeClients) {
		try {
			client.close();
		} catch {
			// already closed
		}
	}
	activeClients = [];
	for (const pid of trackedPids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already exited
		}
	}
	trackedPids = [];
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
	tempDirs = [];
});

describe("resolveMcpTimeoutMs", () => {
	test("falls back to 30_000 for Infinity, -Infinity, NaN, <= 0, empty, and non-numeric inputs", () => {
		expect(resolveMcpTimeoutMs(undefined)).toBe(30_000);
		expect(resolveMcpTimeoutMs(null)).toBe(30_000);
		expect(resolveMcpTimeoutMs("")).toBe(30_000);
		expect(resolveMcpTimeoutMs("   ")).toBe(30_000);
		expect(resolveMcpTimeoutMs(Infinity)).toBe(30_000);
		expect(resolveMcpTimeoutMs("Infinity")).toBe(30_000);
		expect(resolveMcpTimeoutMs(-Infinity)).toBe(30_000);
		expect(resolveMcpTimeoutMs(Number.NaN)).toBe(30_000);
		expect(resolveMcpTimeoutMs("not-a-number")).toBe(30_000);
		expect(resolveMcpTimeoutMs(0)).toBe(30_000);
		expect(resolveMcpTimeoutMs(-1)).toBe(30_000);
		expect(resolveMcpTimeoutMs("-500")).toBe(30_000);
		expect(resolveMcpTimeoutMs(true)).toBe(30_000);
	});

	test("clamps positive finite values with Math.ceil up to 600_000 ms", () => {
		expect(resolveMcpTimeoutMs(0.2)).toBe(1);
		expect(resolveMcpTimeoutMs(250)).toBe(250);
		expect(resolveMcpTimeoutMs("4500")).toBe(4_500);
		expect(resolveMcpTimeoutMs(600_000)).toBe(600_000);
		expect(resolveMcpTimeoutMs(999_999_999)).toBe(600_000);
		expect(resolveMcpTimeoutMs("999999999")).toBe(600_000);
	});
});

describe("sanitizeMcpInstructions", () => {
	test("strips control and bidi chars while keeping newlines and tabs, and caps at 16_384", () => {
		const raw = `\x00\x07\x1b[31mLine 1\r\n\t\u202eLine 2\u2066\u2069\x7f`;
		const clean = sanitizeMcpInstructions(raw);

		expect(clean).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/);
		expect(clean).toContain("\n\t");
		expect(clean).toContain("Line 1");
		expect(clean).toContain("Line 2");

		const huge = "A".repeat(MAX_INSTRUCTIONS_CHARS + 5_000);
		expect(sanitizeMcpInstructions(huge).length).toBe(MAX_INSTRUCTIONS_CHARS);
	});
});

describe("McpClient transport hardening", () => {
	test("clamps non-finite/negative constructor timeouts safely and still handshakes normally", async () => {
		const script = `
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					}
				}
			}
		`;
		for (const badTimeout of [Infinity, Number.NaN, -1, 0]) {
			const { config } = makeScriptServer("clamp-ctor", script);
			const client = trackClient(new McpClient(config, badTimeout));
			await client.start();
			expect((client as unknown as { timeoutMs: number }).timeoutMs).toBe(30_000);
			client.close();
		}
	});

	test("null JSON-RPC line before initialize response never crashes client", async () => {
		const { config } = makeScriptServer(
			"null-line",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write("null\\n");
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		expect(client.instructions).toBe("");
	});

	test("primitive, array, and malformed lines before tools/list response are skipped cleanly", async () => {
		const { config } = makeScriptServer(
			"primitive-lines",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					} else if (msg.method === "tools/list") {
						process.stdout.write("null\\n123\\n[]\\n\\"noise\\"\\ntrue\\n{broken\\n");
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping" }] } }) + "\\n");
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		const tools = await client.listTools();
		expect(tools).toEqual([{ name: "ping" }]);
	});

	test("handles non-object and missing-message msg.error without secondary crashes", async () => {
		const { config } = makeScriptServer(
			"odd-errors",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					} else if (msg.method === "tools/call") {
						const mode = msg.params?.name;
						if (mode === "str") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: "raw-string-err" }) + "\\n");
						} else if (mode === "num") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: 500 }) + "\\n");
						} else if (mode === "empty-obj") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: {} }) + "\\n");
						}
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		await expect(client.callTool("str", {})).rejects.toThrow("raw-string-err");
		await expect(client.callTool("num", {})).rejects.toThrow("500");
		await expect(client.callTool("empty-obj", {})).rejects.toThrow("{}");
	});

	test("resolves result when server sends explicit error: null alongside result", async () => {
		const { config } = makeScriptServer(
			"null-error-field",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: null, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					} else if (msg.method === "tools/list") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: null, result: { tools: [{ name: "ok" }] } }) + "\\n");
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		expect(await client.listTools()).toEqual([{ name: "ok" }]);
	});

	test("caps oversized initialize.instructions and strips control/bidi characters", async () => {
		const { config } = makeScriptServer(
			"huge-instructions",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						const instructions = "\\u0000\\u0007\\u202eHello\\r\\n\\tWorld\\u2066\\u007f " + "Z".repeat(32_000);
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { protocolVersion: "2025-06-18", instructions },
						}) + "\\n");
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		expect(client.instructions.length).toBe(MAX_INSTRUCTIONS_CHARS);
		expect(client.instructions).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/);
		expect(client.instructions.startsWith("Hello\n\tWorld ")).toBe(true);
	});

	test("fast-exiting child does not emit unhandled EPIPE on proc.stdin during start()", async () => {
		const uncaught: Error[] = [];
		const onUncaught = (err: Error) => {
			uncaught.push(err);
		};
		process.on("uncaughtException", onUncaught);
		try {
			const { config } = makeScriptServer("fast-exit", "process.exit(1);\n");
			const client = trackClient(new McpClient(config, 2_000));
			await expect(client.start()).rejects.toThrow(/exited|not writable/i);
			await Bun.sleep(50);
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});

	test("child exiting right after initialize does not trigger unhandled EPIPE on subsequent write", async () => {
		const uncaught: Error[] = [];
		const onUncaught = (err: Error) => {
			uncaught.push(err);
		};
		process.on("uncaughtException", onUncaught);
		try {
			const { config } = makeScriptServer(
				"exit-after-init",
				`
				const rl = Bun.stdin.stream().getReader();
				const dec = new TextDecoder();
				let buf = "";
				while (true) {
					const { done, value } = await rl.read();
					if (done) break;
					buf += dec.decode(value, { stream: true });
					let nl;
					while ((nl = buf.indexOf("\\n")) !== -1) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) continue;
						const msg = JSON.parse(line);
						if (msg.method === "initialize") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
							process.exit(0);
						}
					}
				}
				`,
			);
			const client = trackClient(new McpClient(config, 2_000));
			await client.start();
			await Bun.sleep(40);
			await expect(client.callTool("echo", { big: "x".repeat(65_536) })).rejects.toThrow(
				/exited|not writable|closed/i,
			);
			await Bun.sleep(50);
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});

	test("failed initialize timeout kills child process cleanly without leaking an orphan", async () => {
		const { config } = makeScriptServer("silent-hang", "setInterval(() => {}, 10_000);\n");

		const client = trackClient(new McpClient(config, 250));
		const errPromise = captureError(client.start());
		const childPid = spawnedPid(client);
		const err = await errPromise;
		expect(err?.message).toMatch(/timed out/i);

		const exited = await waitForPidExit(childPid);
		expect(exited).toBe(true);
	});

	test("failed initialize JSON-RPC error kills child process cleanly without leaking", async () => {
		const { config } = makeScriptServer(
			"init-error",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "handshake refused" } }) + "\\n");
					}
				}
			}
			`,
		);

		const client = trackClient(new McpClient(config, 3_000));
		const errPromise = captureError(client.start());
		const childPid = spawnedPid(client);
		const err = await errPromise;
		expect(err?.message).toContain("handshake refused");

		const exited = await waitForPidExit(childPid);
		expect(exited).toBe(true);
	});

	test("un-delimited >16 MiB stdout flood triggers buffer-cap rejection and closes child", async () => {
		const { config } = makeScriptServer(
			"flooder",
			`
			process.stdout.on("error", () => process.exit(0));
			const chunk = Buffer.alloc(1024 * 1024, 0x41); // 1 MiB of 'A', no newline
			for (let i = 0; i < 18; i++) {
				process.stdout.write(chunk);
			}
			setInterval(() => {}, 10_000);
			`,
		);

		const client = trackClient(new McpClient(config, 5_000));
		const errPromise = captureError(client.start());
		const childPid = spawnedPid(client);
		const err = await errPromise;
		expect(err?.message).toContain(`exceeded ${MAX_BUFFER_BYTES} byte buffer`);

		const exited = await waitForPidExit(childPid);
		expect(exited).toBe(true);
	});

	test("resets bufferBytes after draining complete lines across many responses", async () => {
		const { config } = makeScriptServer(
			"multi-response",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			const payload = "x".repeat(64 * 1024);
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					} else if (msg.method === "tools/call") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: payload }] } }) + "\\n");
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		for (let i = 0; i < 5; i++) {
			const res = await client.callTool("big", {});
			expect(Array.isArray(res.content) ? res.content[0]?.text?.length : 0).toBe(64 * 1024);
		}
		expect((client as unknown as { bufferBytes: number }).bufferBytes).toBe(0);
	});

	test("handles multi-byte UTF-8 JSON-RPC response split across chunks cleanly", async () => {
		const { config } = makeScriptServer(
			"split-utf8",
			`
			const rl = Bun.stdin.stream().getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (true) {
				const { done, value } = await rl.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
					} else if (msg.method === "tools/call") {
						const frame = Buffer.from(
							JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "merhaba 🌍🚀" }] } }) + "\\n",
							"utf8",
						);
						const cut = frame.indexOf(0xf0) + 2; // split inside 4-byte emoji
						process.stdout.write(frame.subarray(0, cut));
						setTimeout(() => process.stdout.write(frame.subarray(cut)), 15);
					}
				}
			}
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		const res = await client.callTool("greet", {});
		expect(Array.isArray(res.content) ? res.content[0]?.text : "").toBe("merhaba 🌍🚀");
	});

	test("handles multi-megabyte 1 KiB-chunked UTF-8 JSON-RPC response and resets bufferBytes", async () => {
		const client = new McpClient({ name: "chunked-mb", command: "true", args: [], env: {} });
		const payload = "ğüşıöç🚀".repeat(125_000);
		const frame = Buffer.from(
			`${JSON.stringify({ jsonrpc: "2.0", id: 77, result: { content: [{ type: "text", text: payload }] } })}\n`,
			"utf8",
		);
		let resolved: unknown;
		const pending = (client as unknown as {
			pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
		}).pending;
		const timer = setTimeout(() => {}, 10_000);
		pending.set(77, { resolve: (v) => { resolved = v; }, reject: (e) => { throw e; }, timer });

		const onData = (client as unknown as { onData: (c: Buffer) => void }).onData.bind(client);
		for (let off = 0; off < frame.length; off += 1024) {
			onData(frame.subarray(off, Math.min(frame.length, off + 1024)));
		}
		clearTimeout(timer);
		expect((resolved as { content: { text: string }[] }).content[0]!.text).toBe(payload);
		expect((client as unknown as { bufferBytes: number }).bufferBytes).toBe(0);
	});

	test("decodes a multi-byte stderr chunk split across two data events", async () => {
		const { config } = makeScriptServer(
			"stderr-split",
			`
			const readline = require("node:readline");
			const rl = readline.createInterface({ input: process.stdin });
			rl.on("line", (line) => {
				const msg = JSON.parse(line);
				if (msg.method !== "initialize") return;
				const bytes = Buffer.from("ğ-uyarı", "utf8");
				process.stderr.write(bytes.subarray(0, 1));
				setTimeout(() => {
					process.stderr.write(bytes.subarray(1));
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
				}, 30);
			});
			`,
		);
		const client = trackClient(new McpClient(config, 3_000));
		await client.start();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(client.lastStderr.includes("\uFFFD")).toBe(false);
		expect(client.lastStderr).toContain("ğ-uyarı");
	});
});
