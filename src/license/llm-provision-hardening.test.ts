import { expect, test } from "bun:test";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	provisionLlmKey,
	topupLlmKey,
} from "./llm-provision.ts";

function tempLedger(): { dir: string; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "svelka-llm-ledger-"));
	return { dir, path: join(dir, "ledger.json") };
}

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("corrupt LLM ledger fails closed before minting a remote key", async () => {
	const { dir, path } = tempLedger();
	let calls = 0;
	try {
		writeFileSync(path, "{not-json");
		await expect(
			provisionLlmKey("user@example.com", "pro", {
				ledgerPath: path,
				managementKey: "mgmt",
				fetchImpl: Object.assign(async () => {
					calls++;
					return response({});
				}, { preconnect: globalThis.fetch.preconnect }),
			}),
		).rejects.toThrow("LLM ledger is corrupt");
		expect(calls).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent provision reserves one email before the remote create", async () => {
	const { dir, path } = tempLedger();
	let postCalls = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "POST") {
			postCalls++;
			await gate;
			return response({ key: "sk-live", data: { hash: "hash-1" } });
		}
		return response({ ok: true });
	}) as typeof fetch;
	try {
		const first = provisionLlmKey("user@example.com", "pro", {
			ledgerPath: path,
			managementKey: "mgmt",
			fetchImpl,
		});
		await Promise.resolve();
		await expect(
			provisionLlmKey("user@example.com", "pro", {
				ledgerPath: path,
				managementKey: "mgmt",
				fetchImpl,
			}),
		).rejects.toThrow("provisioning");
		expect(postCalls).toBe(1);
		release();
		const created = await first;
		expect(created.created).toBe(true);
		expect(postCalls).toBe(1);
	} finally {
		release?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("failed monthly-reset patch resumes without minting a second key", async () => {
	const { dir, path } = tempLedger();
	let posts = 0;
	let patches = 0;
	let failReset = true;
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "POST") {
			posts++;
			return response({ key: "sk-live", data: { hash: "hash-1" } });
		}
		patches++;
		if (failReset) return response({ error: "temporary" }, 503);
		return response({ ok: true });
	}) as typeof fetch;
	try {
		await expect(
			provisionLlmKey("user@example.com", "pro", {
				ledgerPath: path,
				managementKey: "mgmt",
				fetchImpl,
			}),
		).rejects.toThrow("HTTP 503");
		const pending = JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			{ state?: string; key?: string }
		>;
		expect(pending["user@example.com"]?.state).toBe("needs_reset");
		expect(pending["user@example.com"]?.key).toBe("sk-live");
		failReset = false;
		const recovered = await provisionLlmKey("user@example.com", "pro", {
			ledgerPath: path,
			managementKey: "mgmt",
			fetchImpl,
		});
		expect(recovered.created).toBe(false);
		expect(recovered.key).toBe("sk-live");
		expect(posts).toBe(1);
		expect(patches).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("top-up retry reuses the pending target instead of adding the amount twice", async () => {
	const { dir, path } = tempLedger();
	writeFileSync(
		path,
		JSON.stringify({
			"user@example.com": {
				hash: "hash-1",
				key: "sk-live",
				limit: 3,
				tier: "pro",
				createdAt: new Date().toISOString(),
			},
		}),
	);
	let fail = true;
	const bodies: string[] = [];
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		bodies.push(String(init?.body ?? ""));
		if (fail) return response({ error: "temporary" }, 503);
		return response({ ok: true });
	}) as typeof fetch;
	try {
		await expect(
			topupLlmKey("user@example.com", 5, {
				ledgerPath: path,
				managementKey: "mgmt",
				fetchImpl,
			}),
		).rejects.toThrow("HTTP 503");
		fail = false;
		const result = await topupLlmKey("user@example.com", 5, {
			ledgerPath: path,
			managementKey: "mgmt",
			fetchImpl,
		});
		expect(result.limit).toBe(8);
		expect(bodies.every((body) => body.includes('"limit":8'))).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
