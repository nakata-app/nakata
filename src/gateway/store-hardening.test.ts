import { expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayStore, opaqueKey } from "./store.ts";

function response(result = "ok") {
	return {
		ok: true,
		result,
		sessionId: "session-1",
		profile: "default",
		cached: false,
	};
}

test("malformed gateway state is rejected instead of being overwritten as empty", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-state-invalid-"));
	const path = join(dir, "state.json");
	const original = `${JSON.stringify({ version: 1, conversations: [], results: {} })}\n`;
	writeFileSync(path, original);
	const store = new GatewayStore(path);
	const conversationKey = opaqueKey("conversation", "api", "default", "c1");
	const requestKey = opaqueKey("request", "api", "default", "c1", "r1");
	try {
		expect(() => store.getResult(requestKey)).toThrow("gateway state invalid collections");
		expect(() => store.commit(conversationKey, requestKey, response())).toThrow(
			"gateway state invalid collections",
		);
		expect(readFileSync(path, "utf8")).toBe(original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("valid-json forged response fields are rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-state-forged-"));
	const path = join(dir, "state.json");
	const requestKey = opaqueKey("request", "api", "default", "c1", "r1");
	writeFileSync(
		path,
		`${JSON.stringify({
			version: 1,
			conversations: {},
			results: {
				[requestKey]: {
					createdAt: new Date().toISOString(),
					response: {
						ok: true,
						result: { forged: true },
						sessionId: "session-1",
						profile: "default",
						cached: false,
					},
				},
			},
		})}\n`,
	);
	try {
		expect(() => new GatewayStore(path).getResult(requestKey)).toThrow(
			`gateway state invalid results.${requestKey}.response.result`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gateway commit fails closed when another live process owns the lock", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-state-lock-"));
	const path = join(dir, "state.json");
	const conversationKey = opaqueKey("conversation", "api", "default", "c1");
	const firstRequest = opaqueKey("request", "api", "default", "c1", "r1");
	const secondRequest = opaqueKey("request", "api", "default", "c1", "r2");
	const seed = new GatewayStore(path);
	seed.commit(conversationKey, firstRequest, response("first"));
	const before = readFileSync(path, "utf8");
	const lockDir = `${path}.lock`;
	mkdirSync(lockDir, { mode: 0o700 });
	writeFileSync(
		join(lockDir, "owner.json"),
		JSON.stringify({ pid: process.pid, token: "held-by-test" }),
		{ mode: 0o600 },
	);
	try {
		const blocked = new GatewayStore(path, 2000, 0);
		expect(() => blocked.commit(conversationKey, secondRequest, response("second"))).toThrow(
			"dir-lock timeout acquiring",
		);
		expect(readFileSync(path, "utf8")).toBe(before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gateway store cache invalidates on external modification, permission downgrade, or symlink swap, and isolates returned copies", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-state-cache-"));
	const path = join(dir, "state.json");
	const conversationKey = opaqueKey("conversation", "api", "default", "c1");
	const firstKey = opaqueKey("request", "api", "default", "c1", "r1");
	const secondKey = opaqueKey("request", "api", "default", "c1", "r2");
	const store = new GatewayStore(path, 2);
	try {
		store.commit(conversationKey, firstKey, response("one"));
		const hit = store.getResult(firstKey)!;
		expect(hit.result).toBe("one");
		hit.result = "mutated-by-caller";
		expect(store.getResult(firstKey)?.result).toBe("one");

		// External writer replaces state file with a new result
		const other = new GatewayStore(path, 2);
		other.commit(conversationKey, secondKey, response("two"));
		expect(store.getResult(secondKey)?.result).toBe("two");

		// Eviction preserves latest maxResults=2 entries
		const thirdKey = opaqueKey("request", "api", "default", "c1", "r3");
		store.commit(conversationKey, thirdKey, response("three"));
		expect(store.getResult(thirdKey)?.result).toBe("three");

		// Permission downgrade invalidates cached read immediately
		chmodSync(path, 0o644);
		expect(() => store.getResult(thirdKey)).toThrow("gateway state must be private");

		// Symlink swap invalidates cached read immediately
		const target = join(dir, "target.json");
		writeFileSync(target, readFileSync(path, "utf8"), { mode: 0o600 });
		unlinkSync(path);
		symlinkSync(target, path);
		expect(() => store.getResult(thirdKey)).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
