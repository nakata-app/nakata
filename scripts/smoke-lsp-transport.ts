#!/usr/bin/env bun
// Smoke test: LspTransport Content-Length framing. The transport's parse path is
// the load-bearing, fiddly part of the LSP client (byte vs char length, frames
// split across chunks, several frames in one chunk), so it is tested in
// isolation. This module is INERT and not yet wired into the loop, so it is
// deliberately NOT registered in scripts/test-all.ts.

import { LspTransport } from "../src/lsp/transport.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function main(): void {
	// ── Single message round-trip: encode then onData ──────────────────────────
	{
		const t = new LspTransport();
		const msg = { jsonrpc: "2.0", id: 1, method: "initialize", params: { rootUri: null } };
		const wire = t.encode(msg);
		check("encode: starts with Content-Length header", wire.startsWith("Content-Length: "));
		check("encode: has the \\r\\n\\r\\n header separator", wire.includes("\r\n\r\n"));
		const body = JSON.stringify(msg);
		check("encode: byte length matches the JSON body byte length", wire.includes(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n`));

		const out = t.onData(Buffer.from(wire, "utf8"));
		check("round-trip: exactly one message parsed", out.length === 1);
		check("round-trip: parsed message equals the encoded one", JSON.stringify(out[0]) === body);
	}

	// ── Multiple messages in one chunk ─────────────────────────────────────────
	{
		const t = new LspTransport();
		const a = { jsonrpc: "2.0", id: 1, result: { ok: true } };
		const b = { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///x", diagnostics: [] } };
		const c = { jsonrpc: "2.0", id: 2, result: null };
		const combined = t.encode(a) + t.encode(b) + t.encode(c);
		const out = t.onData(Buffer.from(combined, "utf8"));
		check("multi: three messages from one chunk", out.length === 3);
		check("multi: first message preserved", JSON.stringify(out[0]) === JSON.stringify(a));
		check("multi: second message preserved", JSON.stringify(out[1]) === JSON.stringify(b));
		check("multi: third message preserved", JSON.stringify(out[2]) === JSON.stringify(c));
	}

	// ── A message split across two chunks (incomplete then completed) ──────────
	{
		const t = new LspTransport();
		const msg = { jsonrpc: "2.0", id: 7, method: "shutdown", params: { detail: "splitme" } };
		const wire = Buffer.from(t.encode(msg), "utf8");
		// Split mid-body so the first chunk has a complete header but a partial body.
		const splitAt = wire.length - 5;
		const first = wire.subarray(0, splitAt);
		const second = wire.subarray(splitAt);

		const out1 = t.onData(first);
		check("split: partial body yields nothing yet", out1.length === 0);
		const out2 = t.onData(second);
		check("split: remainder completes the message", out2.length === 1);
		check("split: completed message is intact", JSON.stringify(out2[0]) === JSON.stringify(msg));
	}

	// ── Header split across chunks (separator straddles the boundary) ──────────
	{
		const t = new LspTransport();
		const msg = { jsonrpc: "2.0", id: 9, result: "hdr-split" };
		const wire = Buffer.from(t.encode(msg), "utf8");
		// Split inside the \r\n\r\n header separator.
		const sepIdx = wire.indexOf("\r\n\r\n", 0, "ascii");
		const first = wire.subarray(0, sepIdx + 2); // "...\r\n" only half the separator
		const second = wire.subarray(sepIdx + 2);
		const out1 = t.onData(first);
		check("header-split: partial header yields nothing yet", out1.length === 0);
		const out2 = t.onData(second);
		check("header-split: remainder completes the message", out2.length === 1 && JSON.stringify(out2[0]) === JSON.stringify(msg));
	}

	// ── Multibyte / UTF-8 body byte-length correctness ─────────────────────────
	{
		const t = new LspTransport();
		// Mix of multibyte scripts and an emoji (4-byte). String length differs
		// sharply from byte length, which is the whole point of this test.
		const text = "açúcar 日本語 Ататюрк 🚀";
		const msg = { jsonrpc: "2.0", id: 3, params: { text } };
		const body = JSON.stringify(msg);
		const byteLen = Buffer.byteLength(body, "utf8");
		const wire = t.encode(msg);
		check("utf8: encoded length is the byte count, not the char count", wire.includes(`Content-Length: ${byteLen}\r\n`));
		check("utf8: byte count exceeds string length here", byteLen > body.length);

		const out = t.onData(Buffer.from(wire, "utf8"));
		check("utf8: round-trips to one message", out.length === 1);
		check("utf8: multibyte text preserved exactly", (out[0] as { params: { text: string } }).params.text === text);

		// Now split that same multibyte body mid-character to prove byte buffering.
		const t2 = new LspTransport();
		const wireBuf = Buffer.from(t2.encode(msg), "utf8");
		const mid = Math.floor(wireBuf.length / 2);
		const o1 = t2.onData(wireBuf.subarray(0, mid));
		const o2 = t2.onData(wireBuf.subarray(mid));
		check("utf8 split: mid-character split still yields nothing on the first half", o1.length === 0);
		check("utf8 split: second half completes and decodes correctly", o2.length === 1 && (o2[0] as { params: { text: string } }).params.text === text);
	}

	// ── Two messages where the chunk boundary lands between them ───────────────
	{
		const t = new LspTransport();
		const a = { jsonrpc: "2.0", id: 1, result: 1 };
		const b = { jsonrpc: "2.0", id: 2, result: 2 };
		const wa = Buffer.from(t.encode(a), "utf8");
		const wb = Buffer.from(t.encode(b), "utf8");
		// First chunk: all of a plus the header of b but a truncated body.
		const cut = wb.length - 3;
		const chunk1 = Buffer.concat([wa, wb.subarray(0, cut)]);
		const chunk2 = wb.subarray(cut);
		const out1 = t.onData(chunk1);
		check("boundary: first chunk yields only the complete message a", out1.length === 1 && JSON.stringify(out1[0]) === JSON.stringify(a));
		const out2 = t.onData(chunk2);
		check("boundary: second chunk completes message b", out2.length === 1 && JSON.stringify(out2[0]) === JSON.stringify(b));
	}

	console.error(`\nsmoke-lsp-transport: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
