import { describe, expect, test } from "bun:test";
import { LspTransport } from "./transport.ts";

describe("LspTransport", () => {
	test("handles split headers, multi-frame chunks, and multibyte UTF-8 split across chunks", () => {
		const t = new LspTransport();
		const m1 = { jsonrpc: "2.0", id: 1, result: { text: "merhaba ğüşıöç 🚀" } };
		const m2 = { jsonrpc: "2.0", id: 2, result: { count: 42 } };
		const wire = Buffer.from(`${t.encode(m1)}${t.encode(m2)}`, "utf8");

		const collected: object[] = [];
		for (let i = 0; i < wire.length; i += 7) {
			collected.push(...t.onData(wire.subarray(i, Math.min(wire.length, i + 7))));
		}
		expect(collected).toEqual([m1, m2]);
	});

	test("handles large 1 MiB+ frame split into 1 KiB chunks", () => {
		const t = new LspTransport();
		const big = { jsonrpc: "2.0", id: 9, result: { text: "αβ".repeat(300_000) } };
		const wire = Buffer.from(t.encode(big), "utf8");
		const collected: object[] = [];
		for (let i = 0; i < wire.length; i += 1024) {
			collected.push(...t.onData(wire.subarray(i, Math.min(wire.length, i + 1024))));
		}
		expect(collected).toEqual([big]);
	});

	test("drops headerless >8 KiB flood and skips malformed/oversized frames cleanly", () => {
		const t = new LspTransport();
		// Headerless garbage > 8 KiB
		expect(t.onData(Buffer.alloc(9000, 0x41))).toEqual([]);
		// Header missing Content-Length, oversized Content-Length, bad JSON body, then valid frame
		const badNoLen = "Content-Type: application/vscode-jsonrpc\r\n\r\n";
		const badHuge = `Content-Length: ${101 * 1024 * 1024}\r\n\r\n`;
		const badJson = "Content-Length: 3\r\n\r\n{x}";
		const valid = t.encode({ jsonrpc: "2.0", id: 3, result: "recovered" });
		const combined = Buffer.from(`${badNoLen}${badHuge}${badJson}${valid}`, "utf8");
		expect(t.onData(combined)).toEqual([{ jsonrpc: "2.0", id: 3, result: "recovered" }]);
	});
});
