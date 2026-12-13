import { describe, expect, test } from "bun:test";
import { resolveWireRelay, toHttpRelay, toWsRelay } from "./wire-relay-config.ts";

describe("wire relay URL normalization", () => {
	test("preserves transport security while converting supported schemes", () => {
		expect(toWsRelay("http://127.0.0.1:9741")).toBe("ws://127.0.0.1:9741");
		expect(toWsRelay("https://relay.example.test:9741")).toBe("wss://relay.example.test:9741");
		expect(toHttpRelay("ws://127.0.0.1:9741")).toBe("http://127.0.0.1:9741");
		expect(toHttpRelay("wss://relay.example.test:9741")).toBe("https://relay.example.test:9741");
	});

	test("rejects malformed and unsupported relay schemes instead of prefix-rewriting them", () => {
		expect(() => toWsRelay("httpx://attacker.invalid")).toThrow("Unsupported Wire relay protocol");
		expect(() => toHttpRelay("wscript://attacker.invalid")).toThrow("Unsupported Wire relay protocol");
		expect(() => toWsRelay("not a relay URL")).toThrow("Invalid Wire relay URL");
	});

	test("resolveWireRelay validates explicit relay input", () => {
		expect(resolveWireRelay("  https://relay.example.test:9741/  ")).toBe("wss://relay.example.test:9741");
		expect(() => resolveWireRelay("file:///tmp/not-a-relay")).toThrow("Unsupported Wire relay protocol");
	});
});
