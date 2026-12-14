#!/usr/bin/env bun
// Smoke test: WebFetch's SSRF host guard + redirect same-origin check. Security-
// critical (the tool fetches arbitrary URLs) and previously untested. Fully
// deterministic / offline: blockedHostReason is a string predicate, isPermittedRedirect
// compares URLs, and the two resolvedHostBlockedReason cases short-circuit before DNS.

import {
	blockedHostReason,
	isPermittedRedirect,
	resolvedHostBlockedReason,
} from "../src/tools/web-fetch.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function syncChecks(): void {
	// ── SSRF vectors that MUST be blocked ──────────────────────────────────────
	const blocked = [
		"localhost",
		"sub.localhost",
		"metadata.google.internal",
		"127.0.0.1",
		"127.1.2.3",
		"10.0.0.1",
		"192.168.1.1",
		"172.16.0.1",
		"172.31.255.255",
		"169.254.169.254",
		"0.0.0.0",
		"::1",
		"[::1]",
		"::",
		"::ffff:127.0.0.1",
		"fc00::1",
		"fe80::1",
		"fec0::1",
		"ff02::1",
	];
	for (const h of blocked) check(`blocks SSRF host: ${h}`, blockedHostReason(h) !== null);

	// ── Public hosts that MUST be allowed (no false positives) ──────────────────
	const allowed = ["example.com", "github.com", "8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "11.0.0.1"];
	for (const h of allowed) check(`allows public host: ${h}`, blockedHostReason(h) === null);

	// ── Escape hatch env ────────────────────────────────────────────────────────
	process.env.SVELKA_WEBFETCH_ALLOW_LOCAL = "1";
	check("SVELKA_WEBFETCH_ALLOW_LOCAL unblocks 127.0.0.1", blockedHostReason("127.0.0.1") === null);
	delete process.env.SVELKA_WEBFETCH_ALLOW_LOCAL;
	check("without the env, 127.0.0.1 is blocked again", blockedHostReason("127.0.0.1") !== null);

	// ── Redirect same-origin policy (www-insensitive; rejects cross host/scheme/port/creds) ──
	check("redirect same host permitted", isPermittedRedirect("https://a.com/x", "https://a.com/y"));
	check("redirect www -> apex permitted", isPermittedRedirect("https://www.a.com/x", "https://a.com/y"));
	check("redirect apex -> www permitted", isPermittedRedirect("https://a.com/x", "https://www.a.com/y"));
	check("redirect cross host rejected", !isPermittedRedirect("https://a.com/x", "https://b.com/y"));
	check("redirect cross scheme rejected", !isPermittedRedirect("https://a.com/x", "http://a.com/y"));
	check("redirect cross port rejected", !isPermittedRedirect("https://a.com/x", "https://a.com:8443/y"));
	check("redirect with embedded creds rejected", !isPermittedRedirect("https://a.com/x", "https://u:p@a.com/y"));
	// The creds guard is `r.username || r.password`. The case above has a username,
	// so it short-circuits on the LEFT operand and never tests the password branch.
	// A password-only URL (empty username) must still be rejected via the right
	// operand; dropping it would let "https://:secret@host" through.
	check("redirect with a password-only credential rejected", !isPermittedRedirect("https://a.com/x", "https://:p@a.com/y"));
	check("redirect to a subdomain rejected", !isPermittedRedirect("https://a.com/x", "https://api.a.com/y"));
	// A malformed Location (servers do send them) must fail closed, not throw: the
	// try/catch returns false for an unparseable redirect or original URL.
	check("an unparseable redirect URL is rejected (fails closed)", !isPermittedRedirect("https://a.com/x", "::: not a url :::"));
	check("an unparseable original URL is rejected (fails closed)", !isPermittedRedirect("garbage", "https://a.com/y"));
}

async function main(): Promise<void> {
	syncChecks();
	// resolvedHostBlockedReason, only cases that short-circuit before any DNS lookup.
	check("resolved guard: literal loopback blocked", (await resolvedHostBlockedReason("127.0.0.1")) !== null);
	check("resolved guard: canonical public IP allowed", (await resolvedHostBlockedReason("8.8.8.8")) === null);
	console.error(`\nsmoke-webfetch: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
