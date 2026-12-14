#!/usr/bin/env bun
// Unit smoke for the auto-resume launchd plist builder (previously untested).
// buildAutoResumePlist writes a plist that launchd executes, so any user- or
// session-derived string it interpolates (sessionId, cwd, args) MUST be
// XML-escaped or an injected `<`/`&`/`"` corrupts the plist (launchd refuses to
// load it) or, worse, injects extra XML nodes. These assertions pin the escaping
// and the structural invariants without touching launchctl or the filesystem.

import {
	autoResumeLabel,
	autoResumePlistPath,
	buildAutoResumePlist,
} from "../src/orchestration/auto-resume-scheduler.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// 1. Label + path derive from the session id.
check("label uses the session id", autoResumeLabel("00000000-0000-4000-8000-000000000201") === "com.nakata.auto-resume.00000000-0000-4000-8000-000000000201");
check("plist path ends with the label .plist", autoResumePlistPath("00000000-0000-4000-8000-000000000201").endsWith("com.nakata.auto-resume.00000000-0000-4000-8000-000000000201.plist"));

// 2. A benign plist is well-formed: one Label, one ProgramArguments array,
//    StartInterval honoring the delay, RunAtLoad false.
{
	const xml = buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000201", cwd: "/tmp/work", bin: "/usr/local/bin/nakata", delaySeconds: 42 });
	check("plist has an xml declaration", xml.startsWith("<?xml"));
	check("plist carries the label", xml.includes("<string>com.nakata.auto-resume.00000000-0000-4000-8000-000000000201</string>"));
	check("StartInterval reflects delaySeconds", xml.includes("<integer>42</integer>"));
	check("RunAtLoad is false", xml.includes("<key>RunAtLoad</key>\n\t<false/>"));
	check("WorkingDirectory is the cwd", xml.includes("<string>/tmp/work</string>"));
	check("bin is the first ProgramArgument", xml.includes("<string>/usr/local/bin/nakata</string>"));
}

// 3. Invalid delays must be rejected rather than silently scheduling work.
for (const delaySeconds of [0, -1, 9.9, Number.NaN, Number.POSITIVE_INFINITY]) {
	let rejected = false;
	try { buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000201", cwd: "/", bin: "/b", delaySeconds }); } catch { rejected = true; }
	check(`invalid delay ${delaySeconds} is rejected`, rejected);
}
{
	const minimum = buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000201", cwd: "/", bin: "/b", delaySeconds: 1 });
	check("minimum valid delay remains one second", minimum.includes("<integer>1</integer>"));
}

// 4. XML INJECTION: a session id / cwd with XML metacharacters must be escaped,
//    never emitted raw. This is the security-relevant invariant.
{
	const evil = `x"><key>RunAtLoad</key><true/><string>`;
	let rejected = false;
	try { buildAutoResumePlist({ sessionId: evil, cwd: "/tmp", bin: "/b", delaySeconds: 5 }); } catch { rejected = true; }
	check("hostile session identity is rejected before XML construction", rejected);
	const xml = buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000201", cwd: `/tmp/&<>"'`, bin: "/b", delaySeconds: 5 });
	check("no raw injected < survives in the label region", !xml.includes(`x"><key>RunAtLoad</key><true/>`));
	check("ampersand in cwd is escaped", xml.includes("&amp;"));
	check("angle brackets in cwd are escaped", xml.includes("&lt;") && xml.includes("&gt;"));
	check("double quote is escaped", xml.includes("&quot;"));
	// The ONLY RunAtLoad node must remain the builder's own <false/>; injection
	// must not add a second, <true/> one.
	const runAtLoadCount = (xml.match(/<key>RunAtLoad<\/key>/g) ?? []).length;
	check("exactly one RunAtLoad key (no injected duplicate)", runAtLoadCount === 1);
	check("no injected <true/> RunAtLoad", xml.includes("<key>RunAtLoad</key>\n\t<false/>"));
}

// 5. Optional maxTurns / maxMs surface as CLI flags; maxMs is converted to
//    whole seconds (ceil).
{
	const xml = buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000201", cwd: "/", bin: "/b", delaySeconds: 5, maxTurns: 7, maxMs: 2500 });
	check("maxTurns becomes --max-turns 7", xml.includes("<string>--max-turns</string>") && xml.includes("<string>7</string>"));
	check("maxMs 2500 becomes --max-time 3 (ceil to seconds)", xml.includes("<string>--max-time</string>") && xml.includes("<string>3</string>"));
}

console.error(`\nsmoke-auto-resume-scheduler: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
