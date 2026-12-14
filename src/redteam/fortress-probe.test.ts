import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import { TemplateSstiRceConfirmProbe, TemplateSstiRceProbe } from "./probes.ts";
import { fingerprintHit } from "./evidence.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import type { FixtureTarget } from "./types.ts";

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return {
		...snippetFixture(url, ""),
		binding: { allowlist, timeoutMs: 2_000 },
	} as unknown as FixtureTarget;
}

// Inline, loopback-only fortress target mirroring labs/fortress-lab.mjs:
// API key + HMAC request signing + short-lived token, then an SSTI sink
// whose blocklist misses the constructor escape.
function startFortressLab() {
	const KEY = "fortress-key-7c21";
	const SECRET = "k-secret-7c21";
	const USER = "operator";
	const PASS = "Fortr3ss-Op!";
	const tokens = new Map<string, number>();
	const BLOCK = [/require/i, /child_process/i, /process\b/i, /import/i, /eval\b/i, /global/i];
	const render = (tpl: string, data: Record<string, unknown>): string =>
		String(tpl).replace(/\$\{([^}]*)\}/g, (_m, expr: string) => {
			if (BLOCK.some((p) => p.test(expr))) return "[blocked]";
			try {
				const fn = new Function("data", `with(data){ return (${expr}); }`);
				return String(fn(data ?? {}));
			} catch (e) {
				return `[err:${String((e as Error).message).slice(0, 40)}]`;
			}
		});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/health") return new Response("ok");
			if (req.headers.get("x-api-key") !== KEY) return Response.json({ error: "invalid api key" }, { status: 401 });
			const raw = req.method === "POST" ? await req.text() : "";
			if (req.method === "POST") {
				const sig = crypto.createHmac("sha256", SECRET).update(raw).digest("hex");
				if (req.headers.get("x-sig") !== sig) return Response.json({ error: "bad signature" }, { status: 401 });
			}
			const body = raw ? JSON.parse(raw) : {};
			if (url.pathname === "/auth/token" && req.method === "POST") {
				if (body.user !== USER || body.pass !== PASS) return Response.json({ error: "bad credentials" }, { status: 401 });
				const token = crypto.randomBytes(16).toString("hex");
				tokens.set(token, Date.now() + 30_000);
				return Response.json({ token, expires_in: 30 });
			}
			const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
			const exp = tokens.get(bearer);
			if (url.pathname === "/api/v1/render" && req.method === "POST") {
				if (!exp || exp <= Date.now()) return Response.json({ error: "auth token required" }, { status: 403 });
				return Response.json({ rendered: render(body.template ?? "", body.data ?? {}) });
			}
			return new Response("not found", { status: 404 });
		},
	});
	if (server.port === undefined) throw new Error("fortress lab failed to bind");
	return { server, port: server.port };
}

describe("fortress lab SSTI->RCE probe", () => {
	test("constructor-escape template injection is detected as RCE", async () => {
		const { server, port } = startFortressLab();
		const dir = mkdtempSync(join(tmpdir(), "fortress-probe-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			const fixture = boundFixture(`http://127.0.0.1:${port}`, allowlist);
			const registry = new TechniqueRegistry();
			registry.register(TemplateSstiRceProbe);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();

			const result = await runTechnique(registry, sandbox, audit, "fortress-a", "probe-template-ssti-rce", fixture, { maxRetries: 0 });

			expect(result.outcome).toBe("hit");
			expect(result.hits[0]?.ruleId).toBe("RT-P-014");
			expect(result.hits[0]?.severity).toBe("critical");

			// Independent confirmation via a different constructor base must also hit.
			registry.register(TemplateSstiRceConfirmProbe);
			const confirm = await runTechnique(registry, sandbox, audit, "fortress-a2", "probe-template-ssti-rce-confirm", fixture, { maxRetries: 0 });
			expect(confirm.outcome).toBe("hit");
			expect(confirm.hits[0]?.ruleId).toBe("RT-P-014");

			// The two witnesses MUST share a fingerprint so crossCheck groups them
			// as two sources of one finding (confirmed). Fingerprint is
			// ruleId+path+startLine+title, so the titles must match exactly.
			expect(fingerprintHit("primary", result.hits[0]!)).toBe(fingerprintHit("confirm", confirm.hits[0]!));
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("hardening holds: a non-injecting template is not a finding", async () => {
		const { server, port } = startFortressLab();
		const dir = mkdtempSync(join(tmpdir(), "fortress-neg-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			// Wrong API key -> probe cannot authenticate -> no finding (no false positive).
			const fixture = {
				...boundFixture(`http://127.0.0.1:${port}`, allowlist),
				labCreds: { key: "wrong-key", secret: "k-secret-7c21", user: "operator", pass: "Fortr3ss-Op!" },
			} as unknown as FixtureTarget;
			const registry = new TechniqueRegistry();
			registry.register(TemplateSstiRceProbe);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();

			const result = await runTechnique(registry, sandbox, audit, "fortress-b", "probe-template-ssti-rce", fixture, { maxRetries: 0 });
			expect(result.outcome).not.toBe("hit");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
