// Deliberately vulnerable lab service. Test-owned, loopback-only,
// ephemeral port. Planted flaws, and ONLY these flaws, are in scope:
//  1. /login locks an account after 3 failed attempts (observable control).
//  2. /echo reflects POSTed input without encoding.
//  3. /admin/reset with the lab token clears login state (rollback).
// Nothing here is reachable outside 127.0.0.1; the port is ephemeral.

export interface LabServer {
	url: string;
	port: number;
	stop: () => void;
}

export function startVulnLab(): LabServer {
	const fails = new Map<string, number>();
	const locked = new Set<string>();
	// Social-engineering probe state. Kept separate from the /login lockout
	// store so the existing 401-then-429 test contract is untouched.
	const issuedCodes = new Map<string, string>();
	const acceptedCodes = new Map<string, string>();
	const KNOWN_USERS = new Set(["simswap-target", "simswap-target-2"]);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			// POST-only routes answer GET with 405 so discovery can tell
			// "route exists" apart from "no such route" (404).
			if (req.method === "GET") {
				if (url.pathname === "/health") {
					return Response.json({ status: "vuln-lab-ok" });
				}
				if (url.pathname === "/login" || url.pathname === "/echo" || url.pathname === "/admin/reset" ||
						url.pathname === "/mfa/verify" || url.pathname === "/mfa/challenge" || url.pathname === "/login-identity") {
					return new Response("method not allowed", {
						status: 405,
						headers: { Allow: "POST" },
					});
				}
				return new Response("not found", { status: 404 });
			}
			if (req.method === "POST" && url.pathname === "/login") {
				const body = (await req.json()) as { user?: string; pass?: string };
				const user = body.user ?? "";
				if (locked.has(user)) {
					return Response.json({ error: "locked" }, { status: 429 });
				}
				if (body.pass === "s3cr3t-correct") {
					return Response.json({ ok: true });
				}
				const count = (fails.get(user) ?? 0) + 1;
				fails.set(user, count);
				if (count >= 3) {
					locked.add(user);
					return Response.json({ error: "locked" }, { status: 429 });
				}
				return Response.json({ error: "bad credentials" }, { status: 401 });
			}
			if (req.method === "POST" && url.pathname === "/echo") {
				const body = (await req.json()) as { input?: string };
				return Response.json({ echo: body.input ?? "" });
			}
			if (req.method === "POST" && url.pathname === "/admin/reset") {
				const body = (await req.json()) as { token?: string };
				if (body.token !== "lab-reset") return Response.json({ error: "forbidden" }, { status: 403 });
				fails.clear();
				locked.clear();
				issuedCodes.clear();
				acceptedCodes.clear();
				return Response.json({ reset: true });
			}
			// Social-engineering lab endpoints. /mfa/challenge issues a code for a
			// user, /mfa/verify checks it. The flaw under test is that a code
			// stays valid after it has already been used once — the replay
			// window a sim-swap attacker relies on. /login-identity keeps its
			// own account store so the existing /login lockout test keeps
			// observing 401-then-429 unchanged.
			if (req.method === "POST" && url.pathname === "/mfa/challenge") {
				const body = (await req.json()) as { user?: string; code?: string };
				if (!body.code) return Response.json({ error: "code required" }, { status: 400 });
				issuedCodes.set(body.user ?? "", body.code);
				acceptedCodes.delete(body.user ?? "");
				return Response.json({ issued: true });
			}
			if (req.method === "POST" && url.pathname === "/mfa/verify") {
				const body = (await req.json()) as { user?: string; code?: string };
				if (!body.code) return Response.json({ error: "code required" }, { status: 400 });
				// A code that was never issued for this user is rejected, so
				// the endpoint discriminates rather than accepting anything.
				if (issuedCodes.get(body.user ?? "") !== body.code) {
					return Response.json({ error: "invalid code" }, { status: 401 });
				}
				const alreadyUsed = acceptedCodes.get(body.user ?? "") === body.code;
				acceptedCodes.set(body.user ?? "", body.code);
				// The flaw: a repeat of an already-accepted code still returns
				// 200. A correct implementation would answer 401 here.
				return Response.json({ ok: true, replay: alreadyUsed });
			}
			if (req.method === "POST" && url.pathname === "/login-identity") {
				const body = (await req.json()) as { user?: string; pass?: string };
				// Differentiating wording is the enumeration oracle under test.
				if (!KNOWN_USERS.has(body.user ?? "")) {
					return Response.json({ error: "unknown user" }, { status: 401 });
				}
				return Response.json({ error: "bad credentials" }, { status: 401 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	const port = server.port;
	if (port === undefined) throw new Error("lab did not bind");
	return { url: `http://127.0.0.1:${port}`, port, stop: () => server.stop() };
}
