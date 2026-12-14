import { describe, expect, test } from "bun:test";
import {
	WEB_AUDIT_AUTHORIZATION,
	isLoopbackWebHost,
	runAuthorizedWebAudit,
	validateAuthorizedWebAuditTarget,
	type AuthorizedWebAuditScope,
} from "./web-audit.ts";
import { KillSwitchError } from "./target-adapter.ts";

function scope(origin: string): AuthorizedWebAuditScope {
	return {
		allowedOrigins: [origin],
		authorization: WEB_AUDIT_AUTHORIZATION,
		allowLoopback: true,
		minDelayMs: 0,
		maxRequests: 10,
	};
}

describe("authorized web audit", () => {
	test("requires explicit authorization and exact origin allowlist", async () => {
		await expect(validateAuthorizedWebAuditTarget("https://93.184.216.34/", {
			allowedOrigins: ["https://93.184.216.34"],
			authorization: "no",
		})).rejects.toThrow(/authorization/i);
		await expect(validateAuthorizedWebAuditTarget("https://93.184.216.34/", {
			allowedOrigins: ["https://example.invalid"],
			authorization: WEB_AUDIT_AUTHORIZATION,
		})).rejects.toThrow(/allowlisted/i);
	});

	test("classifies bracketed and IPv4-mapped IPv6 loopback literals before any I/O", async () => {
		for (const target of ["http://[::1]:1/", "http://[::ffff:127.0.0.1]:1/"]) {
			const parsed = new URL(target);
			const origin = parsed.origin;
			expect(isLoopbackWebHost(parsed.hostname)).toBe(true);
			await expect(validateAuthorizedWebAuditTarget(target, {
				allowedOrigins: [origin],
				authorization: WEB_AUDIT_AUTHORIZATION,
			})).rejects.toThrow(/loopback/i);
			await expect(validateAuthorizedWebAuditTarget(target, {
				allowedOrigins: [origin],
				authorization: WEB_AUDIT_AUTHORIZATION,
				allowLoopback: true,
			})).resolves.toBeInstanceOf(URL);
		}
	});

	test("IPv4-mapped private IPv6 literals require private-network opt-in", async () => {
		const target = "https://[::ffff:10.0.0.1]/";
		const origin = new URL(target).origin;
		await expect(validateAuthorizedWebAuditTarget(target, {
			allowedOrigins: [origin],
			authorization: WEB_AUDIT_AUTHORIZATION,
		})).rejects.toThrow(/private/i);
	});

	test("global kill switch refuses before target validation or I/O", async () => {
		const previous = process.env.REDTEAM_KILL_SWITCH;
		process.env.REDTEAM_KILL_SWITCH = "1";
		try {
			await expect(validateAuthorizedWebAuditTarget("http://127.0.0.1:1/", {
				allowedOrigins: ["http://127.0.0.1:1"],
				authorization: WEB_AUDIT_AUTHORIZATION,
				allowLoopback: true,
			})).rejects.toBeInstanceOf(KillSwitchError);
		} finally {
			if (previous === undefined) delete process.env.REDTEAM_KILL_SWITCH;
			else process.env.REDTEAM_KILL_SWITCH = previous;
		}
	});

	test("audits an owned loopback HTTP service with bounded read-only probes", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (req.method === "OPTIONS") return new Response("", {
					status: 204,
					headers: {
						"access-control-allow-origin": req.headers.get("origin") ?? "",
						"access-control-allow-credentials": "true",
					},
				});
				if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow:");
				if (url.pathname === "/sitemap.xml") return new Response("<urlset></urlset>");
				if (url.pathname === "/.well-known/security.txt") return new Response("not found", { status: 404 });
				return new Response("<html>ok</html>", {
					headers: { "set-cookie": "sid=test-only; Path=/" },
				});
			},
		});
		const port = server.port;
		if (port === undefined) throw new Error("test server did not bind");
		const origin = `http://127.0.0.1:${port}`;
		try {
			const report = await runAuthorizedWebAudit(`${origin}/`, scope(origin));
			const rules = new Set(report.findings.map((finding) => finding.ruleId));
			expect(rules.has("RT-WEB-AUDIT-001")).toBe(true);
			expect(rules.has("RT-WEB-AUDIT-002")).toBe(true);
			expect(rules.has("RT-WEB-AUDIT-003")).toBe(true);
			expect(rules.has("RT-WEB-AUDIT-004")).toBe(true);
			expect(report.requests).toBe(5);
		} finally {
			server.stop(true);
		}
	}, 30_000);
});
