#!/usr/bin/env bun

// anchorReceipt/readAnchor build a `git notes` command via execSync (a shell).
// Their ONLY defense against shell command injection is the input validation:
// commitHash must be /^[0-9a-f]{7,40}$/ and proofHash /^[0-9a-f]+$/. This smoke
// locks that invariant: any commitHash/proofHash carrying a shell metacharacter
// must be rejected BEFORE execSync runs (returns false/null, never reaches the
// shell). Malicious inputs must not create the sentinel file the payload would.

import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchorReceipt, readAnchor } from "../src/proof-chain/anchor.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

const SENTINEL = join(tmpdir(), `svelka-anchor-pwned-${process.pid}`);
rmSync(SENTINEL, { force: true });

// If injection worked, this payload would `touch` the sentinel file.
const inject = `abc; touch ${SENTINEL} ;`;
const injectSub = `abc$(touch ${SENTINEL})`;
const injectBacktick = `abc\`touch ${SENTINEL}\``;

// commitHash injection attempts -> must be rejected (false / null).
check("anchorReceipt rejects '; touch' in commitHash", anchorReceipt(inject, 1, "deadbeef") === false);
check("anchorReceipt rejects $() in commitHash", anchorReceipt(injectSub, 1, "deadbeef") === false);
check("anchorReceipt rejects backticks in commitHash", anchorReceipt(injectBacktick, 1, "deadbeef") === false);
check("readAnchor rejects '; touch' in commitHash", readAnchor(inject) === null);
check("readAnchor rejects $() in commitHash", readAnchor(injectSub) === null);

// proofHash injection attempts (valid commitHash) -> must be rejected.
const goodCommit = "deadbeef";
check("anchorReceipt rejects '; touch' in proofHash", anchorReceipt(goodCommit, 1, inject) === false);
check("anchorReceipt rejects quote-escape in proofHash", anchorReceipt(goodCommit, 1, `x" ; touch ${SENTINEL} ; echo "`) === false);
check("anchorReceipt rejects $() in proofHash", anchorReceipt(goodCommit, 1, injectSub) === false);

// The decisive check: NO injection payload created the sentinel file.
check("no injection reached the shell (sentinel absent)", !existsSync(SENTINEL));

// Uppercase hex is intentionally rejected too (regex is lowercase-only) -> not
// an injection, just a well-formedness guard we don't want to loosen silently.
check("uppercase hex commitHash rejected", readAnchor("DEADBEEF") === null);

rmSync(SENTINEL, { force: true });
console.error(`\nsmoke-anchor-injection: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
