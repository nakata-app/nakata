import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import {
	LEGACY_WATCHDOG_LABEL,
	removeWatchdogPlistIfUnchanged,
	WATCHDOG_LABEL,
	watchdogPlistIdentity,
	writeWatchdogPlist,
	xmlEscape,
} from "./watchdog-cron.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("xmlEscape", () => {
	test("escapes XML metacharacters", () => {
		expect(xmlEscape(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;f");
	});

	test("plain text passes through unchanged", () => {
		expect(xmlEscape("sade metin 123")).toBe("sade metin 123");
	});

	test("empty string stays empty", () => {
		expect(xmlEscape("")).toBe("");
	});
});

test("watchdog plist write replaces a symlink leaf without truncating its target", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-watchdog-"));
	roots.push(root);
	const target = join(root, "unrelated.txt");
	const plist = join(root, "watchdog.plist");
	writeFileSync(target, "do-not-touch", "utf8");
	symlinkSync(target, plist);

	writeWatchdogPlist(plist, "<plist>safe</plist>\n");

	expect(readFileSync(target, "utf8")).toBe("do-not-touch");
	expect(lstatSync(plist).isSymbolicLink()).toBe(false);
	expect(readFileSync(plist, "utf8")).toBe("<plist>safe</plist>\n");
});

test("delayed watchdog cleanup never deletes a replacement plist", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-watchdog-race-"));
	roots.push(root);
	const plist = join(root, "watchdog.plist");
	writeWatchdogPlist(plist, "old\n");
	const oldIdentity = watchdogPlistIdentity(plist);

	// Simulate stopLoop() scheduling an async unload, followed immediately by a
	// new autonomous start atomically replacing the same plist path.
	writeWatchdogPlist(plist, "new\n");
	removeWatchdogPlistIfUnchanged(plist, oldIdentity);

	expect(existsSync(plist)).toBe(true);
	expect(readFileSync(plist, "utf8")).toBe("new\n");
});

test("watchdog cleanup removes the unchanged plist it unloaded", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-watchdog-cleanup-"));
	roots.push(root);
	const plist = join(root, "watchdog.plist");
	writeWatchdogPlist(plist, "old\n");
	const identity = watchdogPlistIdentity(plist);

	removeWatchdogPlistIfUnchanged(plist, identity);

	expect(existsSync(plist)).toBe(false);
});

// removeWatchdogCronSync resolves plists under os.homedir(), which Bun fixes at
// process start. Run it in a child with HOME and a fake launchctl so the real
// ~/Library/LaunchAgents is never touched.
function runSyncCleanup(root: string): string[] {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	const log = join(root, "launchctl.log");
	writeFileSync(join(bin, "launchctl"), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
	const entry = join(import.meta.dir, "watchdog-cron.ts");
	const result = spawnSync(process.execPath, ["-e", `import { removeWatchdogCronSync } from ${JSON.stringify(entry)}; removeWatchdogCronSync();`], {
		env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: join(root, "home") },
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

describe.skipIf(platform() !== "darwin")("removeWatchdogCronSync", () => {
	test("unloads and deletes both current and legacy plists before returning", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-watchdog-sync-"));
		roots.push(root);
		const agents = join(root, "home", "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		for (const label of [WATCHDOG_LABEL, LEGACY_WATCHDOG_LABEL]) writeFileSync(join(agents, `${label}.plist`), "<plist/>\n");

		const calls = runSyncCleanup(root);

		expect(calls).toEqual([
			`unload ${join(agents, `${WATCHDOG_LABEL}.plist`)}`,
			`unload ${join(agents, `${LEGACY_WATCHDOG_LABEL}.plist`)}`,
		]);
		expect(existsSync(join(agents, `${WATCHDOG_LABEL}.plist`))).toBe(false);
		expect(existsSync(join(agents, `${LEGACY_WATCHDOG_LABEL}.plist`))).toBe(false);
	});

	test("does nothing when no watchdog plist exists", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-watchdog-sync-none-"));
		roots.push(root);
		expect(runSyncCleanup(root)).toEqual([]);
	});
});
