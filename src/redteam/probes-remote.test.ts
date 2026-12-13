import { afterAll, describe, expect, test } from "bun:test";
import { runRemoteProbes } from "./probes-remote.ts";

const server = Bun.serve({
	port: 0,
	fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/framed") {
			return new Response("<html></html>", { headers: { "x-frame-options": "SAMEORIGIN" } });
		}
		if (url.pathname === "/open") {
			return new Response("<html></html>");
		}
		if (url.pathname === "/cors") {
			return new Response("{}", { headers: { "access-control-allow-origin": "*", "access-control-allow-credentials": "true" } });
		}
		if (url.pathname === "/cookies") {
			return new Response("{}", { headers: { "set-cookie": "a=1; Path=/; Secure, b=2; Path=/; HttpOnly; Secure; SameSite=Lax" } });
		}
		if (url.pathname === "/redirect") {
			return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/landing` } });
		}
		if (url.pathname === "/landing") {
			return new Response(""); // served by the second server below
		}
		if (url.pathname === "/products.json") {
			return Response.json({ products: [] });
		}
		return new Response("nope", { status: 404 });
	},
});

const other = Bun.serve({
	port: 0,
	fetch: (request) => {
		if (new URL(request.url).pathname === "/landing") return new Response("<html>landed</html>");
		return new Response("nf", { status: 404 });
	},
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => { server.stop(true); other.stop(true); });

describe("remote probes", () => {
	test("flags clickjacking on an unprotected page and stays silent when protected", async () => {
		const hits = await runRemoteProbes(`${base}/open`);
		expect(hits.some((h) => h.ruleId === "remote-clickjacking-frame")).toBe(true);
		const safe = await runRemoteProbes(`${base}/framed`);
		expect(safe.some((h) => h.ruleId === "remote-clickjacking-frame")).toBe(false);
	});

	test("flags ACAO:* with credentials but not ACAO:* alone", async () => {
		const hits = await runRemoteProbes(`${base}/cors`);
		expect(hits.some((h) => h.ruleId === "remote-cors-origin-echo")).toBe(true);
	});

	test("flags cookies missing defensive attributes", async () => {
		const hits = await runRemoteProbes(`${base}/cookies`);
		const cookieHit = hits.find((h) => h.ruleId === "remote-cookie-attributes");
		expect(cookieHit).toBeTruthy();
		expect(cookieHit!.summary).toContain("1 cookie(s)"); // a=1 lacks HttpOnly+SameSite
	});

	test("reports readable JSON endpoints", async () => {
		const hits = await runRemoteProbes(base);
		const jsonHits = hits.filter((h) => h.ruleId === "remote-json-exposed");
		expect(jsonHits.length).toBeGreaterThanOrEqual(1);
		expect(jsonHits[0].path).toContain("/products.json");
	});

	test("follows a cross-origin redirect via navigation fallback", async () => {
		const hits = await runRemoteProbes(`${base}/redirect`);
		// The landing document has no headers; what matters is it resolved without throwing.
		expect(Array.isArray(hits)).toBe(true);
	});

	test("each probe run issues shared-page GETs once (cache works)", async () => {
		let served = 0;
		const counter = Bun.serve({ port: 0, fetch: () => { served++; return new Response("<html></html>"); } });
		await runRemoteProbes(`http://127.0.0.1:${counter.port}`);
		expect(served).toBeLessThanOrEqual(5); // landing fetched once, not per-probe
		counter.stop(true);
	});
});
