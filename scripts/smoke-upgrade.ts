// Smoke test for /upgrade. No network is required: the git-checkout path is the
// deterministic one (the npm-wrapper path is exercised lightly by asserting it
// does NOT take the git-checkout branch when the wrapper env var is set).

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkForUpdate, UPGRADE_PACKAGE, upgradeCommand, upgradeDecision, upgradePackage } from "../src/commands/builtin/upgrade.ts";
import type { CommandContext } from "../src/commands/types.ts";
import { SVELKA_VERSION } from "../src/version.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const ctx: CommandContext = {
	cwd: "/tmp", sessionId: "smoke", sessionPath: "", model: "m",
	settings: {}, toolNames: [], commands: [],
};

async function main(): Promise<void> {
	check("upgrade targets the published wrapper package", UPGRADE_PACKAGE === "nakata-cli");

	// ── 1. git-checkout mode (no wrapper env): honest, not an error ──────────────
	console.error("[1] git-checkout mode");
	{
		const saved = { nakata: process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER, legacy: process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER };
		delete process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER;
		delete process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER;
		const r = await upgradeCommand.execute({ args: [], raw: "/upgrade" }, ctx);
		check("says it is a git checkout", /git checkout/i.test(r.content));
		check("reports the current version", r.content.includes(SVELKA_VERSION));
		check("suggests git pull", /git pull/i.test(r.content));
		check("not an error (honest no-op)", r.isError !== true);
		if (saved.nakata !== undefined) process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER = saved.nakata;
		if (saved.legacy !== undefined) process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER = saved.legacy;
	}

	// ── 2. npm-wrapper version decision (pure: no registry/global install) ───────
	console.error("[2] npm-wrapper version decision");
	check("older installs upgrade", upgradeDecision("0.1.8", "0.1.9") === "upgrade");
	check("matching installs stay current", upgradeDecision("0.1.9", "0.1.9") === "current");
	check("newer local builds never downgrade", upgradeDecision("0.1.10", "0.1.9") === "ahead");

	// ── 3. checkForUpdate() startup probe must be non-blocking ───────────────────
	// Regression for a real bug: checkForUpdate() was documented as
	// "fire-and-forget, never blocks startup" but called npmLatest(), which uses
	// spawnSync -- a synchronous subprocess call with a 20s timeout hitting the
	// network. That froze the whole TUI boot on `npm view`. Fixed by an async
	// execFile-based path. Prove two things: (a) it returns a Promise instead of
	// blocking the caller, and (b) the current thread of execution is free to
	// keep running (e.g. a timer fires) *before* the awaited probe resolves,
	// using a slow fake `npm` on PATH to simulate registry latency.
	console.error("[3] checkForUpdate() does not block the event loop");
	{
		const saved = { nakataWrapper: process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER, legacyWrapper: process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER, path: process.env.PATH };
		const fakeBinDir = mkdtempSync(join(tmpdir(), "svelka-fake-npm-"));
		const fakeNpmPath = join(fakeBinDir, "npm");
		// Slow fake npm: sleeps before printing a version, standing in for a slow
		// registry round-trip. If checkForUpdate() were still synchronous, nothing
		// else could run until this process exits.
		writeFileSync(fakeNpmPath, "#!/bin/sh\nsleep 0.3\necho 9.9.9\n");
		chmodSync(fakeNpmPath, 0o755);
		process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER = "1";
		delete process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER;
		process.env.PATH = `${fakeBinDir}:${saved.path ?? ""}`;

		const callSite = performance.now();
		const pending = checkForUpdate();
		const returnedImmediately = performance.now() - callSite;
		check(
			"returns a Promise synchronously (call site does not block)",
			typeof (pending as unknown as { then?: unknown }).then === "function" && returnedImmediately < 250,
		);

		let timerFiredBeforeResolve = false;
		const timerFired = new Promise<void>((resolve) => {
			setTimeout(() => {
				timerFiredBeforeResolve = true;
				resolve();
			}, 5);
		});
		await Promise.race([timerFired, pending]);
		check("event loop keeps running while the probe is in flight (a 5ms timer fires first)", timerFiredBeforeResolve);

		const notice = await pending;
		check(
			"resolves with the upgrade notice once the slow probe completes",
			notice === `Nakata 9.9.9 is available (you have ${SVELKA_VERSION}). Run /upgrade to update.`,
		);

		if (saved.nakataWrapper !== undefined) process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER = saved.nakataWrapper;
		else delete process.env.NAKATA_INSTALLED_VIA_NPM_WRAPPER;
		if (saved.legacyWrapper !== undefined) process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER = saved.legacyWrapper;
		else delete process.env.SVELKA_INSTALLED_VIA_NPM_WRAPPER;
		if (saved.path !== undefined) process.env.PATH = saved.path;
	}

	// ── 4. package selection: an install keeps updating from the package it came from ──
	// nakata-cli and svelka-cli both own the `nakata` bin link, so installing the other
	// one over an existing install fails with EEXIST. The wrapper exports its own name.
	console.error("[4] upgradePackage() selection");
	check("defaults to nakata-cli", upgradePackage({}) === "nakata-cli");
	check("honours a svelka-cli install", upgradePackage({ NAKATA_WRAPPER_PACKAGE: "svelka-cli" }) === "svelka-cli");
	check("legacy SVELKA_ env name works too", upgradePackage({ SVELKA_WRAPPER_PACKAGE: "svelka-cli" }) === "svelka-cli");
	check("honours a nakata-cli install", upgradePackage({ NAKATA_WRAPPER_PACKAGE: "nakata-cli" }) === "nakata-cli");
	check("unknown package names are ignored (value reaches npm install)", upgradePackage({ NAKATA_WRAPPER_PACKAGE: "left-pad" }) === "nakata-cli");
	check("shell metacharacters are ignored", upgradePackage({ NAKATA_WRAPPER_PACKAGE: "nakata-cli; rm -rf /" }) === "nakata-cli");

	// ── 5. /upgrade end to end against a fake npm that records its calls ───────────
	// Runs in a child process: Bun resolves `npm` for spawnSync from the PATH the process was
	// started with, so a PATH edited at runtime would silently reach the real registry.
	console.error("[5] /upgrade installs the package it came from");
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-fake-npm-upgrade-"));
		const log = join(dir, "calls.log");
		writeFileSync(
			join(dir, "npm"),
			'#!/bin/sh\necho "$@" >> "$FAKE_NPM_LOG"\ncase "$1" in\n  view) echo 9.9.9 ;;\n  install) if [ -n "$FAKE_NPM_FAIL" ]; then echo "npm error code EEXIST" >&2; exit 1; fi ;;\nesac\n',
		);
		chmodSync(join(dir, "npm"), 0o755);
		const upgradeModule = join(import.meta.dir, "..", "src", "commands", "builtin", "upgrade.ts");
		writeFileSync(
			join(dir, "run.ts"),
			`import { upgradeCommand } from ${JSON.stringify(upgradeModule)};\n` +
				'const ctx: any = { cwd: "/tmp", sessionId: "smoke", sessionPath: "", model: "m", settings: {}, toolNames: [], commands: [] };\n' +
				'console.log(JSON.stringify(await upgradeCommand.execute({ args: [], raw: "/upgrade" } as any, ctx)));\n',
		);
		const runUpgrade = (extra: Record<string, string | undefined>): { result: { content: string; isError?: boolean }; calls: string } => {
			writeFileSync(log, "");
			const env: Record<string, string | undefined> = {
				...process.env,
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				FAKE_NPM_LOG: log,
				NAKATA_INSTALLED_VIA_NPM_WRAPPER: "1",
				NAKATA_WRAPPER_PACKAGE: undefined,
				SVELKA_WRAPPER_PACKAGE: undefined,
				SVELKA_INSTALLED_VIA_NPM_WRAPPER: undefined,
				FAKE_NPM_FAIL: undefined,
				...extra,
			};
			const out = spawnSync(process.execPath, ["run", join(dir, "run.ts")], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000 });
			const line = (out.stdout ?? "").trim().split("\n").filter(Boolean).pop() ?? "{}";
			return { result: JSON.parse(line), calls: readFileSync(log, "utf8") };
		};

		let run = runUpgrade({});
		check("nakata-cli install checks and installs nakata-cli", run.calls.includes("view nakata-cli version") && run.calls.includes("install -g nakata-cli@latest") && run.result.isError !== true);

		run = runUpgrade({ NAKATA_WRAPPER_PACKAGE: "svelka-cli" });
		check("svelka-cli install stays on svelka-cli (no EEXIST swap)", run.calls.includes("view svelka-cli version") && run.calls.includes("install -g svelka-cli@latest") && !run.calls.includes("nakata-cli") && run.result.isError !== true);

		run = runUpgrade({ NAKATA_WRAPPER_PACKAGE: "left-pad" });
		check("an unknown package name falls back to nakata-cli", run.calls.includes("install -g nakata-cli@latest") && !run.calls.includes("left-pad"));

		run = runUpgrade({ FAKE_NPM_FAIL: "1" });
		check("bin-link conflict is an error that explains the fix", run.result.isError === true && run.result.content.includes("npm uninstall -g svelka-cli && npm install -g nakata-cli"));

		run = runUpgrade({ FAKE_NPM_FAIL: "1", NAKATA_WRAPPER_PACKAGE: "svelka-cli" });
		check("a failed svelka-cli install does not suggest the swap", run.result.isError === true && !run.result.content.includes("npm uninstall -g svelka-cli"));
	}

	console.error(`\n${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

// Top-level await: this file contains no test() blocks, so `bun test` only keeps
// the process alive while the module body is running. A fire-and-forget main()
// was cut off mid-flight under load (it stopped after section [3]), which made
// the suite depend on scheduling instead of assertions.
await main();
