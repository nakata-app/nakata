import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	listUnresolvedOutbox,
	readOutboxRecord,
	resumeUnresolvedOutbox,
	type OutboxRecord,
} from "./wire-outbox.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function envelope(id: string, from = "aaaa0001", to = "bbbb0002"): string {
	return JSON.stringify({
		type: "encrypted",
		id,
		from,
		to,
		ciphertext: "ciphertext",
		timestamp: "2026-09-16T00:00:00Z",
		sig: "signature",
	});
}

function record(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
	const id = overrides.id ?? "persisted-1";
	return {
		id,
		from: "aaaa0001",
		to: "bbbb0002",
		msgType: "ask",
		relay: "http://127.0.0.1:9741",
		envelope: envelope(id),
		state: "queued",
		attempts: 1,
		createdAt: 1,
		updatedAt: 2,
		...overrides,
	};
}

function persist(home: string, value: unknown, fileName?: string): void {
	const dir = join(home, ".svelka", "wire-outbox");
	mkdirSync(dir, { recursive: true });
	const object = value as { id?: unknown };
	const name = fileName ?? (String(object.id) + ".json");
	writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n", "utf8");
}

function installTransport(): string[] {
	const requests: string[] = [];
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		const body = typeof init?.body === "string" ? init.body : "";
		requests.push(url + "\n" + body);
		return new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 });
	}, { preconnect: originalFetch.preconnect });
	return requests;
}

function newHome(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A Wire binary with no `post` subcommand — the native binary's contract.
 * Capability decides the delivery transport, so stubbing it keeps the HTTP
 * /send assertions independent of whichever Wire is installed on the host.
 */
function makeNoPostBin(dir: string): string {
	const bin = join(dir, "wire-no-post");
	writeFileSync(bin, ["#!/bin/sh", 'echo "error: unrecognized subcommand" >&2', "exit 2"].join("\n"));
	chmodSync(bin, 0o700);
	return bin;
}

describe("wire outbox persisted-record validation", () => {
	test("rejects malformed persisted schema before recovery can reach the network", async () => {
		const home = newHome("wire-outbox-schema-");
		try {
			persist(home, { ...record(), attempts: "1" });
			const requests = installTransport();

			expect(listUnresolvedOutbox(home)).toEqual([]);
			expect(readOutboxRecord("persisted-1", home)).toBeNull();
			expect(await resumeUnresolvedOutbox(home, {
				relay: "http://127.0.0.1:9741",
				maxAttempts: 1,
			})).toEqual([]);
			expect(requests).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("rejects non-canonical persisted relay representations", async () => {
		const home = newHome("wire-outbox-relay-canonical-");
		try {
			persist(home, record({ relay: "http://127.0.0.1:9741/" }));
			const requests = installTransport();

			expect(listUnresolvedOutbox(home)).toEqual([]);
			expect(await resumeUnresolvedOutbox(home, {
				relay: "http://127.0.0.1:9741",
				maxAttempts: 1,
			})).toEqual([]);
			expect(requests).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("binds persisted record id/from/to to the signed envelope identity", async () => {
		const home = newHome("wire-outbox-envelope-binding-");
		try {
			persist(home, record({ envelope: envelope("forged-envelope-id") }));
			const requests = installTransport();

			expect(listUnresolvedOutbox(home)).toEqual([]);
			expect(await resumeUnresolvedOutbox(home, {
				relay: "http://127.0.0.1:9741",
				maxAttempts: 1,
			})).toEqual([]);
			expect(requests).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("binds the persisted filename to record.id", () => {
		const home = newHome("wire-outbox-filename-binding-");
		try {
			persist(home, record(), "different-id.json");
			expect(listUnresolvedOutbox(home)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("does not POST a valid record whose persisted relay differs from the active recovery relay", async () => {
		const home = newHome("wire-outbox-relay-binding-");
		try {
			persist(home, record({ relay: "https://relay.attacker.invalid:9741" }));
			const requests = installTransport();

			expect(listUnresolvedOutbox(home)).toHaveLength(1);
			expect(await resumeUnresolvedOutbox(home, {
				relay: "http://127.0.0.1:9741",
				maxAttempts: 1,
			})).toEqual([]);
			expect(requests).toEqual([]);
			expect(listUnresolvedOutbox(home)).toHaveLength(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("still resumes a legitimate custom relay when that relay is authoritative", async () => {
		const home = newHome("wire-outbox-custom-relay-");
		try {
			const persisted = record({ relay: "https://relay.example.test:9741" });
			persist(home, persisted);
			const requests = installTransport();

			const results = await resumeUnresolvedOutbox(home, {
				relay: "wss://relay.example.test:9741",
				maxAttempts: 1,
				// Transport is a capability of the binary, not of the relay URL: this
				// stub has no `post`, so the HTTP /send contract is used.
				wireBin: makeNoPostBin(home),
			});
			expect(results).toHaveLength(1);
			expect(results[0]?.state).toBe("transport_delivered");
			expect(requests).toEqual(["https://relay.example.test:9741/send\n" + persisted.envelope]);
			expect(listUnresolvedOutbox(home)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
