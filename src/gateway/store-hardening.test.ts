import { expect, test } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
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
