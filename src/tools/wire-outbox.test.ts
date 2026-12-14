import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	listUnresolvedOutbox,
	outboxIsEmpty,
	readOutboxRecord,
	resumeUnresolvedOutbox,
	sendDurable,
} from "./wire-outbox.ts";

const originalFetch = globalThis.fetch;
const roots: string[] = [];
const postCalls = new Map<string, string[]>();

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	postCalls.clear();
});

// Fake Wire binary captures the exact signed-envelope JSON shape for --emit-only.
// Transport is tested separately through the real HTTP /send path.
function makeFakeBin(dir: string): string {
	const bin = join(dir, "wire");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'if [ "$1" = "send" ]; then',
			"  printf '{\"type\":\"encrypted\",\"id\":\"fake-msg-%s\",\"from\":\"aaaa0001\",\"to\":\"bbbb0002\",\"ciphertext\":\"x\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"sig\":\"x\"}\\n' \"$$\"",
			"  exit 0",
			"fi",
			'echo "unsupported" >&2',
			"exit 1",
		].join("\n"),
	);
	chmodSync(bin, 0o700);
	return bin;
}

function newHome(): string {
	const home = mkdtempSync(join(tmpdir(), "wire-outbox-"));
	roots.push(home);
	return home;
}

// Each planned response is returned by fetch to Wire's actual /send endpoint.
// "crash" simulates a network failure, "offline" is retryable 503, "rejected" is
// terminal 400, and "ok" is an accepted Wire transport hand-off.
function planPosts(
	dir: string,
	plan: string[],
	beforePost?: (body: string) => void,
): { calls: () => string[] } {
	const calls = postCalls.get(dir) ?? [];
	postCalls.set(dir, calls);
	const remaining = [...plan];
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		expect(url).toBe("http://127.0.0.1:9741/send");
		expect(init?.method).toBe("POST");
		const body = typeof init?.body === "string" ? init.body : "";
		calls.push(body);
		beforePost?.(body);
		const result = remaining.shift() ?? "crash";
		if (result === "crash") throw new Error("ECONNREFUSED");
		if (result === "offline") {
			return new Response('{"status":"rejected","error":"peer offline","retryable":true}', { status: 503 });
		}
		if (result === "rejected") {
			return new Response('{"status":"rejected","error":"blocked","retryable":false}', { status: 400 });
		}
		return new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 });
	}, { preconnect: originalFetch.preconnect });
	return { calls: () => calls };
}

describe("sendDurable", () => {
	test("journals the exact signed envelope BEFORE POST and resolves to transport_delivered on 200", async () => {
		const home = newHome();
		const wireBin = makeFakeBin(home);
		const { calls } = planPosts(home, ["ok"], (body) => {
			const id = (JSON.parse(body) as { id: string }).id;
			expect(readOutboxRecord(id, home)?.envelope).toBe(body);
		});
		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "hello",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
		});
		expect(res.state).toBe("transport_delivered");
		expect(res.delivery).toBe("dispatched");
		expect(res.attempts).toBe(1);
		expect(calls()).toHaveLength(1);
		expect(outboxIsEmpty(home)).toBe(true);
	});

	test("a non-retryable rejection is a TERMINAL, VISIBLE state and does not retry", async () => {
		const home = newHome();
		const wireBin = makeFakeBin(home);
		const { calls } = planPosts(home, ["rejected", "rejected"]);
		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "denied",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
		});
		expect(res.state).toBe("rejected");
		expect(res.error).toContain("400");
		expect(res.error).toContain("blocked");
		expect(calls()).toHaveLength(1);
	});

	test("transient network errors retry with backoff and eventually succeed", async () => {
		const home = newHome();
		const wireBin = makeFakeBin(home);
		const { calls } = planPosts(home, ["crash", "offline", "ok"]);
		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "retry me",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
			maxAttempts: 4,
		});
		expect(res.state).toBe("transport_delivered");
		expect(res.attempts).toBe(3);
		expect(calls()).toHaveLength(3);
		expect(calls()[0]).toBe(calls()[1]);
		expect(calls()[1]).toBe(calls()[2]);
	});

	test("exhausting all retries leaves the record UNRESOLVED (queued) on disk", async () => {
		const home = newHome();
		const wireBin = makeFakeBin(home);
		planPosts(home, ["crash", "crash", "crash"]);
		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "never lands",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
			maxAttempts: 3,
		});
		expect(res.state).toBe("queued");
		expect(outboxIsEmpty(home)).toBe(false);
		const unresolved = listUnresolvedOutbox(home);
		expect(unresolved).toHaveLength(1);
		expect(unresolved[0]!.id).toBe(res.id);
		expect(readOutboxRecord(res.id, home)?.lastError).toContain("ECONNREFUSED");
	});

	test("resumeUnresolvedOutbox re-POSTs the journaled envelope byte-for-byte after a simulated crash", async () => {
		const home = newHome();
		const wireBin = makeFakeBin(home);
		const { calls } = planPosts(home, ["crash"]);
		const first = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "crash then resume",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
			maxAttempts: 1,
		});
		expect(first.state).toBe("queued");
		expect(listUnresolvedOutbox(home)).toHaveLength(1);
		const envelopeBefore = readOutboxRecord(first.id, home)?.envelope;
		expect(envelopeBefore).toBeTruthy();

		planPosts(home, ["ok"]);
		// The resuming process must deliver with the transport contract the record
		// was journaled under: this fake binary has no `post`, so HTTP /send.
		const results = await resumeUnresolvedOutbox(home, { wireBin });
		expect(results).toHaveLength(1);
		expect(results[0]!.state).toBe("transport_delivered");
		expect(calls().at(-1)).toBe(envelopeBefore!);
		expect(outboxIsEmpty(home)).toBe(true);
	});

	// Regression: the local Unix-socket Wire has `post` and no HTTP relay. When a
	// merge resolved this contract to "HTTP only", every send on a `post`-capable
	// host ended up queued forever (ECONNREFUSED) and smoke-wire-lifecycle-runtime
	// refused the build. The transport must follow binary capability.
	test("a post-capable wire delivers through `post`, never the HTTP surface", async () => {
		const home = newHome();
		const postBin = join(home, "wire-post");
		writeFileSync(
			postBin,
			[
				"#!/bin/sh",
				'if [ "$1" = "send" ]; then',
				"  printf '{\"type\":\"encrypted\",\"id\":\"fake-post-%s\",\"from\":\"aaaa0001\",\"to\":\"bbbb0002\",\"ciphertext\":\"x\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"sig\":\"x\"}\\n' \"$$\"",
				"  exit 0",
				"fi",
				'if [ "$1" = "post" ]; then',
				"  cat > /dev/null",
				"  printf '{\"status\":\"accepted\",\"delivery\":\"dispatched\"}\\n'",
				"  exit 0",
				"fi",
				'echo "error: unrecognized subcommand" >&2',
				"exit 2",
			].join("\n"),
		);
		chmodSync(postBin, 0o700);
		let httpCalls = 0;
		globalThis.fetch = Object.assign(async () => {
			httpCalls += 1;
			throw new Error("HTTP surface must not be used for a post-capable wire");
		}, { preconnect: originalFetch.preconnect });

		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "socket delivery",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin: postBin,
		});
		expect(res.state).toBe("transport_delivered");
		expect(res.delivery).toBe("dispatched");
		expect(httpCalls).toBe(0);
	});

	test("a capture failure (bad binary/local state) never journals a phantom record", async () => {		const home = newHome();
		const wireBin = join(home, "wire-broken");
		writeFileSync(wireBin, "#!/bin/sh\nexit 1\n");
		chmodSync(wireBin, 0o700);
		const res = await sendDurable({
			from: "aaaa0001",
			to: "bbbb0002",
			message: "unreachable identity",
			relay: "http://127.0.0.1:9741",
			home,
			wireBin,
		});
		expect(res.state).toBe("terminal_failure");
		expect(outboxIsEmpty(home)).toBe(true);
		expect(existsSync(join(home, ".svelka", "wire-outbox"))).toBe(false);
	});
});
