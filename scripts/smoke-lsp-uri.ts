#!/usr/bin/env bun
// Smoke test for src/lsp/uri.ts: pathToUri / uriToPath, the file:// <-> absolute
// path bridge the LSP layer uses (documents are identified by URI, the rest of
// Svelka works in absolute paths). Both delegate to node:url, so the contract
// being pinned is the percent-encoding/decoding and the file:// scheme, plus the
// round-trip invariant. Fully hermetic (no I/O, no network), pure functions. 0
// coverage before this. Every value was captured with a bun probe first. The
// file src/lsp/uri.ts is <40 lines, so the earlier >=40-line census filter had
// hidden it; this suite closes that gap. ASCII source (the unicode path is built
// from an escape so the file stays plain ASCII).
//
// Pins: an absolute path becomes a file:// URI; a space is percent-encoded as
// %20; utf8 + the reserved '#'/'?' chars are percent-encoded; a URI decodes back
// to its path; %20 decodes to a space; and path -> URI -> path round-trips for
// both an ascii path with a literal '%' and a unicode path.

import { pathToUri, uriToPath } from "../src/lsp/uri.ts";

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

function main(): void {
	const eAcute = "é"; // 'é', kept as an escape so this file stays ASCII
	const uniPath = `/tmp/${eAcute}#?.ts`;

	// ── pathToUri ──────────────────────────────────────────────────────────────
	check("an absolute path becomes a file:// URI", pathToUri("/a/b.ts") === "file:///a/b.ts");
	check("the result always carries the file:// scheme", pathToUri("/x").startsWith("file://"));
	check("a space is percent-encoded as %20", pathToUri("/a b/c.ts") === "file:///a%20b/c.ts");
	check("utf8 and reserved #/? are percent-encoded", pathToUri(uniPath) === "file:///tmp/%C3%A9%23%3F.ts");

	// ── uriToPath ────────────────────────────────────────────────────────────────
	check("a file:// URI decodes back to its path", uriToPath("file:///a/b.ts") === "/a/b.ts");
	check("%20 decodes back to a space", uriToPath("file:///a%20b/c.ts") === "/a b/c.ts");

	// ── round-trip invariant (path -> URI -> path) ─────────────────────────────
	check("an ascii path with a literal % round-trips", uriToPath(pathToUri("/a b/x%y.ts")) === "/a b/x%y.ts");
	check("a unicode path round-trips", uriToPath(pathToUri(uniPath)) === uniPath);

	console.error(`\nsmoke-lsp-uri: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
