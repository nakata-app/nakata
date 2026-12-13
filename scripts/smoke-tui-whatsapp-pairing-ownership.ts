#!/usr/bin/env bun
// Smoke test for TUI2 WhatsApp-pairing ownership (src/tui2/entry.ts).
//
// BUG THIS GUARDS AGAINST: startWhatsAppPairing(jid) runs a multi-second async
// chain (dynamic Baileys import, auth-dir setup, a fetchLatestBaileysVersion
// network call) before it can touch `whatsAppSetup`. During that window the
// user can press Esc to close the wizard (whatsAppSetup = null) and run
// /whatsapp again to open a BRAND NEW one. Every mutation inside
// startWhatsAppPairing only checked `if (!whatsAppSetup) return` — truthy, not
// "is this still MY wizard" — so a slow first pairing attempt finishing after
// a second one started would silently overwrite the second wizard's live
// state (QR code, status, step) with the first attempt's data, and clobber
// `whatsAppCleanup` with the wrong socket's unsubscribe, permanently orphaning
// the second socket's event listeners (wired but never torn down: a real
// resource leak + confusing pairing-status split-brain visible to the user).
//
// This is a source-level structural check: startWhatsAppPairing is a closure
// inside entry.ts's ~6000-line interactive dispatcher, coupled to a dozen
// other closures (whatsAppSetup, requestRender, turnState, launchdLoad/Unload)
// and a real Baileys socket/network call — not unit-testable without a real
// PTY + mocked WhatsApp backend. Matches the existing convention of
// smoke-tui-command-routing.ts / smoke-tui-exit-cleanup.ts for invariants over
// this same file.

import { readFileSync } from "node:fs";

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
	const source = readFileSync("src/tui2/whatsapp-pairing.ts", "utf8");

	const fnMatch = source.match(
		/const start = async \(jid: string\): Promise<void> => \{([\s\S]*?)\n\t\};/,
	);
	check("startWhatsAppPairing function exists", fnMatch !== null);
	const fn = fnMatch?.[1] ?? "";

	// The pairing attempt must pin the wizard instance it was started for at
	// entry, before the first await.
	check(
		"pins the wizard instance to `target` before any await",
		/const target = deps\.getWizard\(\);\s*\n\s*if \(!target\) return;/.test(fn),
	);

	// Every mutation after the socket factory's await must compare identity
	// against `target`, never trust a bare truthy `whatsAppSetup` check (which
	// only proves SOME wizard is open, not that it's this attempt's wizard).
	check(
		"has no post-await bare-truthy whatsAppSetup guard (the regression shape)",
		!/if \(!deps\.getWizard\(\)\) return;/.test(fn),
	);
	const identityGuardCount = (fn.match(/if \(deps\.getWizard\(\) !== target\) return;/g) ?? []).length;
	check(
		"has at least 3 identity-pinned guards (onConnectionUpdate, QR-render callback, subscribe, catch)",
		identityGuardCount >= 3,
	);

	// The mutations themselves must write through `target`, not the live
	// `whatsAppSetup` variable (which may now point at an unrelated, newer
	// wizard instance).
	check("writes .status through target, not whatsAppSetup", /target\.status = /.test(fn));
	check("writes .qr through target, not whatsAppSetup", /target\.qr = /.test(fn));
	check("writes .step through target, not whatsAppSetup", /target\.step = /.test(fn));
	check("writes .error through target, not whatsAppSetup", /target\.error = /.test(fn));
	check(
		"no stray whatsAppSetup.<field> writes remain inside the function body",
		!/deps\.getWizard\(\)\.(status|qr|step|error) = /.test(fn),
	);

	console.error(`\nsmoke-tui-whatsapp-pairing-ownership: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
