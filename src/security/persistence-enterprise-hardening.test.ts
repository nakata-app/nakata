import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import {
	readEnterpriseSecurityPreference,
	setEnterpriseSecurityPreference,
} from "./enterprise-activation.ts";
import type { EnterpriseIntegrationConfig } from "./enterprise-integrations.ts";
import {
	acknowledgeEnterpriseSiemEvent,
	claimEnterpriseSiemEvent,
	enqueueEnterpriseSiemEvent,
	failEnterpriseSiemEvent,
	getEnterpriseSiemQueueEntry,
	getEnterpriseSiemQueueStatus,
	listDueEnterpriseSiemEventIds,
} from "./enterprise-siem-outbox.ts";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(dir, 0o700);
	tempRoots.push(dir);
	return dir;
}

function makeFifo(path: string): void {
	const result = spawnSync("mkfifo", [path], { encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`mkfifo failed (${result.status}): ${result.stderr}`);
	}
}

function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	if (typeof child.pid !== "number") {
		throw new Error("failed to create dead child pid");
	}
	return child.pid;
}

function siemConfig(queueFile: string): EnterpriseIntegrationConfig {
	return {
		version: 1,
		siem: {
			kind: "splunk-hec",
			endpoint: "https://splunk.example.test/services/collector/event",
			tokenEnv: "SIEM_TEST_TOKEN",
			queueFile,
		},
	};
}

function validSiemEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		eventId: "evt-1234567890",
		event: { action: "tool.attempt", outcome: "info" },
		createdAt: new Date().toISOString(),
		attempts: 0,
		nextAttemptAt: Date.now(),
		...overrides,
	};
}

function writeOutboxRaw(path: string, content: string, mode = 0o600): void {
	writeFileSync(path, content, { mode });
	chmodSync(path, mode);
}

afterEach(() => {
	for (const dir of tempRoots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("atomicWriteFile hardening", () => {
	test("writes UTF-8 content atomically with 0600 mode and leaves no .tmp siblings", () => {
		const root = makeTempDir("gen064-atomic-ok-");
		const target = join(root, "state.json");
		const payload = JSON.stringify({ note: "merhaba dünya 🔐", count: 42 });

		atomicWriteFile(target, payload);

		expect(readFileSync(target, "utf8")).toBe(payload);
		expect(lstatSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(root)).toEqual(["state.json"]);
	});

	test("overwrites an existing regular file atomically and tightens permissions to 0600", () => {
		const root = makeTempDir("gen064-atomic-overwrite-");
		const target = join(root, "state.json");
		writeFileSync(target, "old-content", { mode: 0o644 });
		chmodSync(target, 0o644);

		atomicWriteFile(target, "new-content");

		expect(readFileSync(target, "utf8")).toBe("new-content");
		expect(lstatSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(root)).toEqual(["state.json"]);
	});

	test("writes empty content cleanly with 0600 mode", () => {
		const root = makeTempDir("gen064-atomic-empty-");
		const target = join(root, "empty.txt");

		atomicWriteFile(target, "");

		expect(readFileSync(target, "utf8")).toBe("");
		expect(lstatSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(root)).toEqual(["empty.txt"]);
	});

	test("enforces 0600 mode via fchmod even under a permissive umask(0000)", () => {
		const root = makeTempDir("gen064-atomic-umask-");
		const target = join(root, "secret.json");
		const previous = process.umask(0o000);
		try {
			atomicWriteFile(target, "top-secret");
		} finally {
			process.umask(previous);
		}
		expect(lstatSync(target).mode & 0o777).toBe(0o600);
		expect(readFileSync(target, "utf8")).toBe("top-secret");
	});

	test("refuses empty path and paths containing NUL bytes", () => {
		const root = makeTempDir("gen064-atomic-nul-");
		expect(() => atomicWriteFile("", "x")).toThrow(/empty path or NUL byte/);
		expect(() => atomicWriteFile(join(root, "bad\0name.json"), "x")).toThrow(/NUL byte/);
		expect(() => atomicWriteFile("\0", "x")).toThrow(/NUL byte/);
		expect(readdirSync(root)).toEqual([]);
	});

	test("refuses pre-existing live symlink target without touching destination or leaving .tmp files", () => {
		const root = makeTempDir("gen064-atomic-live-sym-");
		const victim = join(root, "victim.txt");
		const link = join(root, "target.json");
		writeFileSync(victim, "untouched", { mode: 0o600 });
		symlinkSync(victim, link);

		expect(() => atomicWriteFile(link, "pwned")).toThrow(/Refusing to overwrite symlink/);
		expect(readFileSync(victim, "utf8")).toBe("untouched");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("refuses pre-existing dangling symlink target without creating destination or leaving .tmp files", () => {
		const root = makeTempDir("gen064-atomic-dangling-sym-");
		const missing = join(root, "does-not-exist.txt");
		const link = join(root, "target.json");
		symlinkSync(missing, link);

		expect(() => atomicWriteFile(link, "pwned")).toThrow(/Refusing to overwrite symlink/);
		expect(existsSync(missing)).toBe(false);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("refuses symlinked parent directory without writing into target directory", () => {
		const root = makeTempDir("gen064-atomic-parent-sym-");
		const outside = join(root, "outside");
		const parentLink = join(root, "alias");
		mkdirSync(outside, { mode: 0o700 });
		symlinkSync(outside, parentLink, "dir");

		expect(() => atomicWriteFile(join(parentLink, "file.json"), "payload")).toThrow(/refuses symlink/);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("refuses symlinked grandparent directory and dangling symlinked ancestor directory", () => {
		const root = makeTempDir("gen064-atomic-grandparent-sym-");
		const outside = join(root, "outside");
		mkdirSync(join(outside, "child"), { recursive: true, mode: 0o700 });
		symlinkSync(outside, join(root, "gp-link"), "dir");
		symlinkSync(join(root, "missing-dir"), join(root, "dangling-dir"), "dir");

		expect(() => atomicWriteFile(join(root, "gp-link", "child", "file.json"), "payload")).toThrow(/refuses symlink/);
		expect(() => atomicWriteFile(join(root, "dangling-dir", "file.json"), "payload")).toThrow(/refuses symlink/);
		expect(readdirSync(join(outside, "child"))).toEqual([]);
	});

	test("refuses overwriting an existing directory target and leaves no .tmp files", () => {
		const root = makeTempDir("gen064-atomic-dir-target-");
		const dirTarget = join(root, "subdir");
		mkdirSync(dirTarget, { mode: 0o700 });

		expect(() => atomicWriteFile(dirTarget, "data")).toThrow(/Refusing to overwrite symlink or non-regular file/);
		expect(lstatSync(dirTarget).isDirectory()).toBe(true);
		expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("refuses overwriting a FIFO target immediately without hanging and leaves no .tmp files", () => {
		const root = makeTempDir("gen064-atomic-fifo-");
		const fifo = join(root, "pipe.json");
		makeFifo(fifo);

		const start = Date.now();
		expect(() => atomicWriteFile(fifo, "data")).toThrow(/Refusing to overwrite symlink or non-regular file/);
		expect(Date.now() - start).toBeLessThan(1_000);
		expect(lstatSync(fifo).isFIFO()).toBe(true);
		expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	test("refuses non-directory parent path", () => {
		const root = makeTempDir("gen064-atomic-file-parent-");
		const fileParent = join(root, "not-a-dir");
		writeFileSync(fileParent, "regular", { mode: 0o600 });

		expect(() => atomicWriteFile(join(fileParent, "child.json"), "data")).toThrow(/parent is not a directory/);
	});

	test("opt-in replaceSymlink replaces a leaf symlink without touching target while still rejecting ancestor symlinks and directories", () => {
		const root = makeTempDir("gen064-atomic-replace-optin-");
		const victim = join(root, "victim.txt");
		writeFileSync(victim, "do-not-touch", { mode: 0o600 });
		const leaf = join(root, "leaf.json");
		symlinkSync(victim, leaf);

		atomicWriteFile(leaf, "repaired", { replaceSymlink: true });

		expect(readFileSync(victim, "utf8")).toBe("do-not-touch");
		expect(lstatSync(leaf).isSymbolicLink()).toBe(false);
		expect(readFileSync(leaf, "utf8")).toBe("repaired");
		expect(lstatSync(leaf).mode & 0o777).toBe(0o600);

		// Still refuses symlinked parent directory even with replaceSymlink: true
		const outside = join(root, "outside");
		mkdirSync(outside, { mode: 0o700 });
		const parentLink = join(root, "parent-link");
		symlinkSync(outside, parentLink, "dir");
		expect(() => atomicWriteFile(join(parentLink, "x.json"), "nope", { replaceSymlink: true })).toThrow(/refuses symlink/);

		// Still refuses directory target even with replaceSymlink: true
		expect(() => atomicWriteFile(outside, "nope", { replaceSymlink: true })).toThrow(/non-regular file/);
	});

	test("permits exact sibling .svelka -> .nakata migration alias ancestor while refusing foreign/chained/leaf .svelka links", () => {
		const root = makeTempDir("gen064-atomic-nakata-alias-");
		const canonical = join(root, ".nakata");
		mkdirSync(canonical, { mode: 0o700 });
		symlinkSync(".nakata", join(root, ".svelka"), "dir");

		atomicWriteFile(join(root, ".svelka", "state.json"), "ok");
		expect(readFileSync(join(canonical, "state.json"), "utf8")).toBe("ok");

		// Leaf .svelka itself is still refused
		expect(() => atomicWriteFile(join(root, ".svelka"), "nope")).toThrow(/Refusing to overwrite symlink/);

		// Foreign .svelka symlink is refused
		const foreignRoot = makeTempDir("gen064-atomic-foreign-svelka-");
		const outside = join(foreignRoot, "outside");
		mkdirSync(outside, { mode: 0o700 });
		symlinkSync(outside, join(foreignRoot, ".svelka"), "dir");
		expect(() => atomicWriteFile(join(foreignRoot, ".svelka", "state.json"), "nope")).toThrow(/refuses symlink/);

		// Chained .svelka -> .nakata -> outside is refused
		const chainRoot = makeTempDir("gen064-atomic-chain-svelka-");
		const chainOut = join(chainRoot, "outside");
		mkdirSync(chainOut, { mode: 0o700 });
		symlinkSync(chainOut, join(chainRoot, ".nakata"), "dir");
		symlinkSync(".nakata", join(chainRoot, ".svelka"), "dir");
		expect(() => atomicWriteFile(join(chainRoot, ".svelka", "state.json"), "nope")).toThrow(/refuses symlink/);
	});
});

describe("dir-lock hardening", () => {
	test("writes owner.json with 0600 permissions even under permissive umask and cleans up on return", () => {
		const root = makeTempDir("gen064-dirlock-mode-");
		const lockDir = join(root, "state.lock");
		const previous = process.umask(0o000);
		let observedMode = 0;
		try {
			const value = withDirLock(lockDir, () => {
				observedMode = lstatSync(join(lockDir, "owner.json")).mode & 0o777;
				return "locked-result";
			});
			expect(value).toBe("locked-result");
		} finally {
			process.umask(previous);
		}
		expect(observedMode).toBe(0o600);
		expect(existsSync(lockDir)).toBe(false);
	});

	test("releases lock directory when callback throws", () => {
		const root = makeTempDir("gen064-dirlock-throw-");
		const lockDir = join(root, "state.lock");

		expect(() =>
			withDirLock(lockDir, () => {
				throw new Error("boom-in-lock");
			}),
		).toThrow("boom-in-lock");
		expect(existsSync(lockDir)).toBe(false);
	});

	test("refuses empty path or NUL byte in lockDir", () => {
		const root = makeTempDir("gen064-dirlock-nul-");
		expect(() => withDirLock("", () => undefined)).toThrow(/non-empty string without NUL bytes/);
		expect(() => withDirLock(join(root, "bad\0.lock"), () => undefined)).toThrow(/NUL bytes/);
	});

	test("refuses live and dangling symlink lockDir without touching targets", () => {
		const root = makeTempDir("gen064-dirlock-sym-");
		const target = join(root, "target");
		mkdirSync(target, { mode: 0o700 });
		const liveLink = join(root, "live.lock");
		symlinkSync(target, liveLink, "dir");

		const danglingLink = join(root, "dangling.lock");
		const missing = join(root, "missing-dir");
		symlinkSync(missing, danglingLink, "dir");

		expect(() => withDirLock(liveLink, () => undefined, 50)).toThrow(/dir-lock refuses symlink/);
		expect(() => withDirLock(danglingLink, () => undefined, 50)).toThrow(/dir-lock refuses symlink/);
		expect(readdirSync(target)).toEqual([]);
		expect(existsSync(missing)).toBe(false);
	});

	test("refuses symlinked parent and grandparent directories before creating lockDir", () => {
		const root = makeTempDir("gen064-dirlock-parent-sym-");
		const outside = join(root, "outside");
		mkdirSync(join(outside, "nested"), { recursive: true, mode: 0o700 });
		const link = join(root, "alias");
		symlinkSync(outside, link, "dir");

		expect(() => withDirLock(join(link, "state.lock"), () => undefined, 50)).toThrow(/dir-lock refuses symlink/);
		expect(() => withDirLock(join(link, "nested", "state.lock"), () => undefined, 50)).toThrow(/dir-lock refuses symlink/);
		expect(existsSync(join(outside, "state.lock"))).toBe(false);
		expect(existsSync(join(outside, "nested", "state.lock"))).toBe(false);
	});

	test("refuses regular file at lockDir", () => {
		const root = makeTempDir("gen064-dirlock-file-");
		const lockFile = join(root, "state.lock");
		writeFileSync(lockFile, "not-a-dir", { mode: 0o600 });

		expect(() => withDirLock(lockFile, () => undefined, 50)).toThrow(/not a directory/);
	});

	test("does not follow symlinked owner.json and treats it as unreadable", () => {
		const root = makeTempDir("gen064-dirlock-owner-sym-");
		const lockDir = join(root, "state.lock");
		mkdirSync(lockDir, { mode: 0o700 });
		const externalOwner = join(root, "external-owner.json");
		writeFileSync(externalOwner, JSON.stringify({ pid: process.pid, token: "external" }), { mode: 0o600 });
		symlinkSync(externalOwner, join(lockDir, "owner.json"));

		// Fresh lock with unreadable symlink owner.json times out without reading external target
		expect(() => withDirLock(lockDir, () => undefined, 40)).toThrow(/dir-lock timeout/);
		expect(readFileSync(externalOwner, "utf8")).toContain("external");

		// Once lockDir mtime is stale, symlinked owner.json is treated as ownerless and recovered safely
		const oldTime = new Date(Date.now() - 10_000);
		utimesSync(lockDir, oldTime, oldTime);
		let ran = false;
		withDirLock(lockDir, () => {
			ran = true;
		}, 500);
		expect(ran).toBe(true);
		expect(readFileSync(externalOwner, "utf8")).toContain("external");
	});

	test("handles FIFO owner.json without hanging via O_NONBLOCK", () => {
		const root = makeTempDir("gen064-dirlock-owner-fifo-");
		const lockDir = join(root, "state.lock");
		mkdirSync(lockDir, { mode: 0o700 });
		makeFifo(join(lockDir, "owner.json"));

		const start = Date.now();
		expect(() => withDirLock(lockDir, () => undefined, 40)).toThrow(/dir-lock timeout/);
		expect(Date.now() - start).toBeLessThan(1_000);

		// Stale lock dir with FIFO owner.json recovers without hanging
		const oldTime = new Date(Date.now() - 10_000);
		utimesSync(lockDir, oldTime, oldTime);
		const recoverStart = Date.now();
		let ran = false;
		withDirLock(lockDir, () => {
			ran = true;
		}, 500);
		expect(ran).toBe(true);
		expect(Date.now() - recoverStart).toBeLessThan(1_000);
	});

	test("handles FIFO and symlinked .recovery.json without hanging or following symlinks", () => {
		const root = makeTempDir("gen064-dirlock-recovery-hazards-");
		const fifoLock = join(root, "fifo.lock");
		mkdirSync(fifoLock, { mode: 0o700 });
		writeFileSync(join(fifoLock, "owner.json"), JSON.stringify({ pid: deadPid(), token: "dead-1" }), { mode: 0o600 });
		makeFifo(join(fifoLock, ".recovery.json"));

		const startFifo = Date.now();
		expect(() => withDirLock(fifoLock, () => undefined, 40)).toThrow(/dir-lock timeout/);
		expect(Date.now() - startFifo).toBeLessThan(1_000);

		const symLock = join(root, "sym.lock");
		mkdirSync(symLock, { mode: 0o700 });
		writeFileSync(join(symLock, "owner.json"), JSON.stringify({ pid: deadPid(), token: "dead-2" }), { mode: 0o600 });
		const target = join(root, "outside-recovery.json");
		writeFileSync(target, JSON.stringify({ pid: deadPid(), token: "outside" }), { mode: 0o600 });
		symlinkSync(target, join(symLock, ".recovery.json"));
		const oldTime = new Date(Date.now() - 10_000);
		utimesSync(target, oldTime, oldTime);

		// staleOwnerless uses lstatSync and returns false for symlinks, so target is never touched
		expect(() => withDirLock(symLock, () => undefined, 40)).toThrow(/dir-lock timeout/);
		expect(existsSync(target)).toBe(true);
	});

	test("recovers a stale dead-PID lock cleanly and creates new 0600 owner.json", () => {
		const root = makeTempDir("gen064-dirlock-dead-recover-");
		const lockDir = join(root, "state.lock");
		mkdirSync(lockDir, { mode: 0o700 });
		writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: deadPid(), token: "dead-owner" }), { mode: 0o600 });

		let ownerMode = 0;
		const result = withDirLock(lockDir, () => {
			ownerMode = lstatSync(join(lockDir, "owner.json")).mode & 0o777;
			return "recovered";
		}, 500);

		expect(result).toBe("recovered");
		expect(ownerMode).toBe(0o600);
		expect(existsSync(lockDir)).toBe(false);
	});

	test("permits exact sibling .svelka -> .nakata migration alias ancestor while refusing foreign/chained .svelka links", () => {
		const root = makeTempDir("gen064-dirlock-nakata-alias-");
		mkdirSync(join(root, ".nakata"), { mode: 0o700 });
		symlinkSync(".nakata", join(root, ".svelka"), "dir");

		let inside = false;
		withDirLock(join(root, ".svelka", "state.lock"), () => {
			inside = true;
			expect(existsSync(join(root, ".nakata", "state.lock", "owner.json"))).toBe(true);
		});
		expect(inside).toBe(true);
		expect(existsSync(join(root, ".nakata", "state.lock"))).toBe(false);

		// Foreign .svelka symlink is refused
		const foreignRoot = makeTempDir("gen064-dirlock-foreign-svelka-");
		const outside = join(foreignRoot, "outside");
		mkdirSync(outside, { mode: 0o700 });
		symlinkSync(outside, join(foreignRoot, ".svelka"), "dir");
		expect(() => withDirLock(join(foreignRoot, ".svelka", "state.lock"), () => undefined, 50)).toThrow(
			/dir-lock refuses symlink/,
		);
	});
});

describe("enterprise-siem-outbox hardening", () => {
	test("full enqueue -> claim -> fail -> retry -> ack lifecycle works with 0600 outbox and 0700 directory", () => {
		const root = makeTempDir("gen064-siem-lifecycle-");
		const queueFile = join(root, "outbox", "siem-outbox.json");
		const cfg = siemConfig(queueFile);

		const id = enqueueEnterpriseSiemEvent(cfg, { action: "tool.exec", outcome: "success", actor: "alice@corp.test" });
		expect(lstatSync(join(root, "outbox")).mode & 0o777).toBe(0o700);
		expect(lstatSync(queueFile).mode & 0o777).toBe(0o600);

		const now = Date.now() + 1_000;
		const claim1 = claimEnterpriseSiemEvent(cfg, id, now)!;
		expect(claim1.eventId).toBe(id);
		expect(claim1.leaseId).toBeTruthy();
		expect(getEnterpriseSiemQueueStatus(cfg).leased).toBe(1);

		failEnterpriseSiemEvent(cfg, id, claim1.leaseId!, new Error("transient 503"));
		const failed = getEnterpriseSiemQueueEntry(cfg, id)!;
		expect(failed.attempts).toBe(1);
		expect(failed.lastError).toBe("transient 503");
		expect(failed.leaseId).toBeUndefined();

		expect(listDueEnterpriseSiemEventIds(cfg, 10, now)).toEqual([]);
		expect(listDueEnterpriseSiemEventIds(cfg, 10, failed.nextAttemptAt + 1)).toEqual([id]);

		const claim2 = claimEnterpriseSiemEvent(cfg, id, failed.nextAttemptAt + 1)!;
		expect(claim2.leaseId).not.toBe(claim1.leaseId);
		acknowledgeEnterpriseSiemEvent(cfg, id, claim2.leaseId!);
		expect(getEnterpriseSiemQueueStatus(cfg)).toEqual({ pending: 0, leased: 0 });
	});

	test("refuses dangling symlink at siem-outbox.json on read (closing existsSync bypass)", () => {
		const root = makeTempDir("gen064-siem-dangling-read-");
		const link = join(root, "siem-outbox.json");
		const missing = join(root, "missing-target.json");
		symlinkSync(missing, link);
		const cfg = siemConfig(link);

		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/symlink/);
		expect(() => listDueEnterpriseSiemEventIds(cfg)).toThrow(/symlink/);
		expect(() => getEnterpriseSiemQueueEntry(cfg, "evt-1")).toThrow(/symlink/);
		expect(existsSync(missing)).toBe(false);
	});

	test("refuses dangling symlink at siem-outbox.json on write without creating target", () => {
		const root = makeTempDir("gen064-siem-dangling-write-");
		const link = join(root, "siem-outbox.json");
		const missing = join(root, "missing-target.json");
		symlinkSync(missing, link);
		const cfg = siemConfig(link);

		expect(() => enqueueEnterpriseSiemEvent(cfg, { action: "a", outcome: "info" })).toThrow(/symlink/);
		expect(() => claimEnterpriseSiemEvent(cfg)).toThrow(/symlink/);
		expect(existsSync(missing)).toBe(false);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
	});

	test("refuses live symlink at siem-outbox.json on both read and write without modifying target", () => {
		const root = makeTempDir("gen064-siem-live-sym-");
		const outside = join(root, "outside.json");
		writeOutboxRaw(outside, JSON.stringify({ version: 1, events: [] }));
		const link = join(root, "siem-outbox.json");
		symlinkSync(outside, link);
		const cfg = siemConfig(link);

		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/symlink/);
		expect(() => enqueueEnterpriseSiemEvent(cfg, { action: "a", outcome: "info" })).toThrow(/symlink/);
		expect(readFileSync(outside, "utf8")).toBe(JSON.stringify({ version: 1, events: [] }));
	});

	test("refuses symlinked ancestor directories (parent and grandparent, live and dangling)", () => {
		const root = makeTempDir("gen064-siem-ancestor-sym-");
		const real = join(root, "real");
		mkdirSync(join(real, "sub"), { recursive: true, mode: 0o700 });
		chmodSync(real, 0o700);
		chmodSync(join(real, "sub"), 0o700);
		symlinkSync(real, join(root, "link-dir"), "dir");
		symlinkSync(join(root, "missing-dir"), join(root, "dangling-dir"), "dir");

		for (const qPath of [
			join(root, "link-dir", "siem-outbox.json"),
			join(root, "link-dir", "sub", "siem-outbox.json"),
			join(root, "dangling-dir", "siem-outbox.json"),
		]) {
			const cfg = siemConfig(qPath);
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/symlink/);
			expect(() => enqueueEnterpriseSiemEvent(cfg, { action: "a", outcome: "info" })).toThrow(/symlink/);
		}
	});

	test("fails closed immediately without hanging when siem-outbox.json is a FIFO", () => {
		const root = makeTempDir("gen064-siem-fifo-");
		const fifo = join(root, "siem-outbox.json");
		makeFifo(fifo);
		chmodSync(fifo, 0o600);
		const cfg = siemConfig(fifo);

		const start = Date.now();
		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/private regular file/);
		expect(() => enqueueEnterpriseSiemEvent(cfg, { action: "a", outcome: "info" })).toThrow(/private regular file/);
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	test("fails closed when siem-outbox.json is a directory", () => {
		const root = makeTempDir("gen064-siem-dir-target-");
		const dirTarget = join(root, "siem-outbox.json");
		mkdirSync(dirTarget, { mode: 0o700 });
		const cfg = siemConfig(dirTarget);

		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/private regular file/);
		expect(() => enqueueEnterpriseSiemEvent(cfg, { action: "a", outcome: "info" })).toThrow(/private regular file/);
	});

	test("rejects NUL byte and relative queueFile paths", () => {
		const root = makeTempDir("gen064-siem-bad-path-");
		expect(() => getEnterpriseSiemQueueStatus(siemConfig(join(root, "bad\0outbox.json")))).toThrow(/NUL bytes/);
		expect(() => getEnterpriseSiemQueueStatus(siemConfig("relative/outbox.json"))).toThrow(/must be absolute/);
	});

	test("refuses oversized (>64 MiB) outbox file", () => {
		const root = makeTempDir("gen064-siem-oversize-");
		const big = join(root, "siem-outbox.json");
		writeOutboxRaw(big, "{}");
		truncateSync(big, 64 * 1024 * 1024 + 1);
		const cfg = siemConfig(big);

		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/no larger than 64 MiB/);
	});

	test("rejects corrupt JSON, non-object root, bad version, and over-capacity queue", () => {
		const root = makeTempDir("gen064-siem-schema-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		writeOutboxRaw(path, "null");
		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/schema or capacity/);

		writeOutboxRaw(path, "[]");
		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/schema or capacity/);

		writeOutboxRaw(path, JSON.stringify({ version: 2, events: [] }));
		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/schema or capacity/);

		writeOutboxRaw(path, JSON.stringify({ version: 1, events: "not-array" }));
		expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/schema or capacity/);
	});

	test("rejects negative, fractional, or non-integer attempts", () => {
		const root = makeTempDir("gen064-siem-attempts-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		for (const badAttempts of [-1, 1.5, "1", null]) {
			writeOutboxRaw(path, JSON.stringify({ version: 1, events: [validSiemEntry({ attempts: badAttempts })] }));
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/invalid event record/);
		}
	});

	test("rejects NaN/overflow/negative nextAttemptAt without throwing RangeError in getEnterpriseSiemQueueStatus", () => {
		const root = makeTempDir("gen064-siem-next-attempt-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		for (const badTs of [-1, 9_000_000_000_000_000, 1e30, null, "12345"]) {
			writeOutboxRaw(path, JSON.stringify({ version: 1, events: [validSiemEntry({ nextAttemptAt: badTs })] }));
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow("SIEM outbox contains an invalid event record.");
		}
	});

	test("rejects invalid leaseUntil and empty/oversized leaseId", () => {
		const root = makeTempDir("gen064-siem-lease-fields-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		for (const override of [
			{ leaseUntil: -10 },
			{ leaseUntil: 9_000_000_000_000_000 },
			{ leaseUntil: "soon" },
			{ leaseUntil: null },
			{ leaseId: "" },
			{ leaseId: "x".repeat(257) },
			{ leaseId: 123 },
		]) {
			writeOutboxRaw(path, JSON.stringify({ version: 1, events: [validSiemEntry(override)] }));
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/invalid event record/);
		}
	});

	test("rejects unparseable or empty createdAt", () => {
		const root = makeTempDir("gen064-siem-created-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		for (const badDate of ["", "not-a-timestamp", 12345]) {
			writeOutboxRaw(path, JSON.stringify({ version: 1, events: [validSiemEntry({ createdAt: badDate })] }));
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/invalid event record/);
		}
	});

	test("rejects invalid eventId, non-object event, and oversized or non-string lastError", () => {
		const root = makeTempDir("gen064-siem-record-fields-");
		const path = join(root, "siem-outbox.json");
		const cfg = siemConfig(path);

		for (const override of [
			{ eventId: "" },
			{ eventId: "e".repeat(257) },
			{ event: null },
			{ event: [] },
			{ lastError: "e".repeat(513) },
			{ lastError: 42 },
		]) {
			writeOutboxRaw(path, JSON.stringify({ version: 1, events: [validSiemEntry(override)] }));
			expect(() => getEnterpriseSiemQueueStatus(cfg)).toThrow(/invalid event record/);
		}
	});

	test("strips ANSI escapes, ASCII control chars, and bidi overrides from lastError", () => {
		const root = makeTempDir("gen064-siem-sanitize-");
		const cfg = siemConfig(join(root, "siem-outbox.json"));
		const id = enqueueEnterpriseSiemEvent(cfg, { action: "tool.exec", outcome: "info" });
		const claim = claimEnterpriseSiemEvent(cfg, id)!;

		const hostile =
			"\u001b[31mERROR\u001b[0m: \u001b]0;pwned-title\u0007bad\r\n\t\u0000\u0007\u007f" +
			"\u202espoofed\u202c\u2066iso\u2069\u200fok";
		failEnterpriseSiemEvent(cfg, id, claim.leaseId!, new Error(hostile));

		const stored = getEnterpriseSiemQueueEntry(cfg, id)!;
		expect(stored.lastError).toBe("ERROR: badspoofedisook");
		expect(stored.lastError).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
	});

	test("sanitizes lastError before slicing to 512 chars", () => {
		const root = makeTempDir("gen064-siem-truncate-");
		const cfg = siemConfig(join(root, "siem-outbox.json"));
		const id = enqueueEnterpriseSiemEvent(cfg, { action: "tool.exec", outcome: "info" });
		const claim = claimEnterpriseSiemEvent(cfg, id)!;

		const prefix = "\u001b[31m".repeat(150); // 750 chars of ANSI escapes
		const message = `${prefix}${"A".repeat(600)}`;
		failEnterpriseSiemEvent(cfg, id, claim.leaseId!, message);

		const stored = getEnterpriseSiemQueueEntry(cfg, id)!;
		expect(stored.lastError).toBe("A".repeat(512));
	});

	test("rejects lease mismatch and empty/unleased lease on both ack and fail", () => {
		const root = makeTempDir("gen064-siem-lease-check-");
		const cfg = siemConfig(join(root, "siem-outbox.json"));
		const id = enqueueEnterpriseSiemEvent(cfg, { action: "tool.exec", outcome: "info" });

		// Unleased event must reject empty or forged lease
		expect(() => acknowledgeEnterpriseSiemEvent(cfg, id, "")).toThrow(/lease changed/);
		expect(() => failEnterpriseSiemEvent(cfg, id, "", new Error("err"))).toThrow(/lease changed/);
		expect(() => acknowledgeEnterpriseSiemEvent(cfg, id, "forged")).toThrow(/lease changed/);

		const claim = claimEnterpriseSiemEvent(cfg, id)!;
		expect(() => acknowledgeEnterpriseSiemEvent(cfg, id, `${claim.leaseId!}x`)).toThrow(/lease changed/);
		expect(() => failEnterpriseSiemEvent(cfg, id, "different-lease", new Error("err"))).toThrow(/lease changed/);
		expect(() => failEnterpriseSiemEvent(cfg, id, "", new Error("err"))).toThrow(/lease changed/);

		// Exact lease still succeeds
		acknowledgeEnterpriseSiemEvent(cfg, id, claim.leaseId!);
		expect(getEnterpriseSiemQueueStatus(cfg).pending).toBe(0);
	});

	test("rejects non-finite, negative, or out-of-range now parameter in claim and listDue", () => {
		const root = makeTempDir("gen064-siem-now-");
		const cfg = siemConfig(join(root, "siem-outbox.json"));
		enqueueEnterpriseSiemEvent(cfg, { action: "tool.exec", outcome: "info" });

		for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 8_640_000_000_000_001]) {
			expect(() => claimEnterpriseSiemEvent(cfg, undefined, badNow)).toThrow(/finite epoch millisecond/);
			expect(() => listDueEnterpriseSiemEventIds(cfg, 10, badNow)).toThrow(/finite epoch millisecond/);
		}
		// Boundary where now + LEASE_DURATION_MS would exceed Date range
		expect(() => claimEnterpriseSiemEvent(cfg, undefined, 8_640_000_000_000_000)).toThrow(/finite epoch millisecond/);
	});

	test("rejects invalid batch limits in listDueEnterpriseSiemEventIds", () => {
		const root = makeTempDir("gen064-siem-limit-");
		const cfg = siemConfig(join(root, "siem-outbox.json"));

		for (const badLimit of [0, -5, 501, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => listDueEnterpriseSiemEventIds(cfg, badLimit)).toThrow(/batch limit/);
		}
	});
});

describe("enterprise-activation hardening", () => {
	test("returns unconfigured disabled state when stateHome, enterprise dir, or activation.json is absent", () => {
		const root = makeTempDir("gen064-act-missing-");
		const missingHome = join(root, "nonexistent-home", "enterprise", "activation.json");
		expect(readEnterpriseSecurityPreference(missingHome)).toEqual({
			configured: false,
			enabled: false,
			filePath: missingHome,
		});
		expect(existsSync(join(root, "nonexistent-home"))).toBe(false);

		const existingHome = join(root, "home-only");
		mkdirSync(existingHome, { mode: 0o700 });
		const missingEnterprise = join(existingHome, "enterprise", "activation.json");
		expect(readEnterpriseSecurityPreference(missingEnterprise)).toEqual({
			configured: false,
			enabled: false,
			filePath: missingEnterprise,
		});

		mkdirSync(join(existingHome, "enterprise"), { mode: 0o700 });
		expect(readEnterpriseSecurityPreference(missingEnterprise)).toEqual({
			configured: false,
			enabled: false,
			filePath: missingEnterprise,
		});
	});

	test("setEnterpriseSecurityPreference writes 0600 atomically even under permissive umask and round-trips", () => {
		const root = makeTempDir("gen064-act-roundtrip-");
		const filePath = join(root, "state-home", "enterprise", "activation.json");
		const previous = process.umask(0o000);
		let enabledPref;
		try {
			enabledPref = setEnterpriseSecurityPreference(true, filePath);
		} finally {
			process.umask(previous);
		}
		expect(enabledPref).toMatchObject({ configured: true, enabled: true, filePath });
		expect(enabledPref.error).toBeUndefined();
		expect(statSync(filePath).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, "state-home", "enterprise")).mode & 0o777).toBe(0o700);
		expect(readEnterpriseSecurityPreference(filePath)).toMatchObject({ configured: true, enabled: true });

		const disabledPref = setEnterpriseSecurityPreference(false, filePath);
		expect(disabledPref).toMatchObject({ configured: true, enabled: false });
		expect(readEnterpriseSecurityPreference(filePath)).toMatchObject({ configured: true, enabled: false });
		expect(readdirSync(join(root, "state-home", "enterprise"))).toEqual(["activation.json"]);
	});

	test("FIFO at activation.json fails closed immediately without hanging on read and write", () => {
		const root = makeTempDir("gen064-act-fifo-");
		const entDir = join(root, "enterprise");
		mkdirSync(entDir, { mode: 0o700 });
		const fifo = join(entDir, "activation.json");
		makeFifo(fifo);
		chmodSync(fifo, 0o600);

		const start = Date.now();
		const readRes = readEnterpriseSecurityPreference(fifo);
		expect(readRes.configured).toBe(true);
		expect(readRes.enabled).toBe(false);
		expect(readRes.error).toContain("regular non-symlink file");
		expect(() => setEnterpriseSecurityPreference(true, fifo)).toThrow(/regular non-symlink file/);
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	test("directory at activation.json fails closed on read and throws on write", () => {
		const root = makeTempDir("gen064-act-dir-leaf-");
		const entDir = join(root, "enterprise");
		mkdirSync(entDir, { mode: 0o700 });
		const dirLeaf = join(entDir, "activation.json");
		mkdirSync(dirLeaf, { mode: 0o700 });

		const readRes = readEnterpriseSecurityPreference(dirLeaf);
		expect(readRes.configured).toBe(true);
		expect(readRes.enabled).toBe(false);
		expect(readRes.error).toContain("regular non-symlink file");
		expect(() => setEnterpriseSecurityPreference(true, dirLeaf)).toThrow(/regular non-symlink file/);
	});

	test("refuses symlinked ancestor strictly above stateHome (live and dangling) even when stateHome does not exist", () => {
		const root = makeTempDir("gen064-act-ancestor-sym-");
		const realParent = join(root, "real-parent");
		mkdirSync(realParent, { mode: 0o700 });
		const liveAlias = join(root, "live-parent");
		symlinkSync(realParent, liveAlias, "dir");

		const livePath = join(liveAlias, "state-home", "enterprise", "activation.json");
		const liveRead = readEnterpriseSecurityPreference(livePath);
		expect(liveRead.configured).toBe(true);
		expect(liveRead.enabled).toBe(false);
		expect(liveRead.error).toContain("refuses symlink");
		expect(() => setEnterpriseSecurityPreference(true, livePath)).toThrow(/refuses symlink/);
		expect(existsSync(join(realParent, "state-home"))).toBe(false);

		const danglingAlias = join(root, "dangling-parent");
		symlinkSync(join(root, "no-such-dir"), danglingAlias, "dir");
		const danglingPath = join(danglingAlias, "state-home", "enterprise", "activation.json");
		const danglingRead = readEnterpriseSecurityPreference(danglingPath);
		expect(danglingRead.configured).toBe(true);
		expect(danglingRead.enabled).toBe(false);
		expect(danglingRead.error).toContain("refuses symlink");
		expect(() => setEnterpriseSecurityPreference(true, danglingPath)).toThrow(/refuses symlink/);
	});

	test("refuses dangling symlinks at stateHome, enterprise dir, and activation.json", () => {
		const root = makeTempDir("gen064-act-dangling-levels-");

		// 1) Dangling stateHome
		const danglingHome = join(root, "dangling-home");
		symlinkSync(join(root, "missing-home"), danglingHome, "dir");
		const p1 = join(danglingHome, "enterprise", "activation.json");
		expect(readEnterpriseSecurityPreference(p1).error).toContain("must be a real directory");
		expect(() => setEnterpriseSecurityPreference(true, p1)).toThrow(/must be a real directory/);

		// 2) Dangling enterprise dir
		const home2 = join(root, "home2");
		mkdirSync(home2, { mode: 0o700 });
		symlinkSync(join(root, "missing-ent"), join(home2, "enterprise"), "dir");
		const p2 = join(home2, "enterprise", "activation.json");
		expect(readEnterpriseSecurityPreference(p2).error).toContain("must be a real directory");
		expect(() => setEnterpriseSecurityPreference(true, p2)).toThrow(/must be a real directory/);

		// 3) Dangling activation.json
		const home3 = join(root, "home3");
		mkdirSync(join(home3, "enterprise"), { recursive: true, mode: 0o700 });
		chmodSync(home3, 0o700);
		chmodSync(join(home3, "enterprise"), 0o700);
		const p3 = join(home3, "enterprise", "activation.json");
		symlinkSync(join(root, "missing-leaf.json"), p3);
		expect(readEnterpriseSecurityPreference(p3).error).toContain("non-symlink");
		expect(() => setEnterpriseSecurityPreference(true, p3)).toThrow(/non-symlink/);
	});

	test("refuses oversized (>16 KiB) activation state on both read and write", () => {
		const root = makeTempDir("gen064-act-oversize-");
		const entDir = join(root, "enterprise");
		mkdirSync(entDir, { mode: 0o700 });
		const filePath = join(entDir, "activation.json");
		writeFileSync(filePath, " ".repeat(16 * 1024 + 1), { mode: 0o600 });
		chmodSync(filePath, 0o600);

		const readRes = readEnterpriseSecurityPreference(filePath);
		expect(readRes.configured).toBe(true);
		expect(readRes.enabled).toBe(false);
		expect(readRes.error).toContain("size limit");
		expect(() => setEnterpriseSecurityPreference(false, filePath)).toThrow(/size limit/);
	});

	test("rejects NUL bytes and empty filePath on read and write", () => {
		const root = makeTempDir("gen064-act-nul-");
		const nulPath = join(root, "enterprise", "act\0.json");

		const readNul = readEnterpriseSecurityPreference(nulPath);
		expect(readNul.configured).toBe(true);
		expect(readNul.enabled).toBe(false);
		expect(readNul.error).toContain("NUL bytes");
		expect(() => setEnterpriseSecurityPreference(true, nulPath)).toThrow(/NUL bytes/);

		const readEmpty = readEnterpriseSecurityPreference("");
		expect(readEmpty.configured).toBe(true);
		expect(readEmpty.enabled).toBe(false);
		expect(readEmpty.error).toContain("NUL bytes");
		expect(() => setEnterpriseSecurityPreference(true, "")).toThrow(/NUL bytes/);
	});

	test("rejects group/world-writable stateHome and permissive enterprise directory", () => {
		const root = makeTempDir("gen064-act-perms-");
		const badHome = join(root, "bad-home");
		mkdirSync(join(badHome, "enterprise"), { recursive: true, mode: 0o700 });
		chmodSync(join(badHome, "enterprise"), 0o700);
		chmodSync(badHome, 0o720);
		const p1 = join(badHome, "enterprise", "activation.json");
		expect(readEnterpriseSecurityPreference(p1).error).toContain("group/world writable");
		expect(() => setEnterpriseSecurityPreference(true, p1)).toThrow(/group\/world writable/);

		const okHome = join(root, "ok-home");
		mkdirSync(okHome, { mode: 0o700 });
		const badEnt = join(okHome, "enterprise");
		mkdirSync(badEnt, { mode: 0o750 });
		chmodSync(badEnt, 0o750);
		const p2 = join(badEnt, "activation.json");
		expect(readEnterpriseSecurityPreference(p2).error).toContain("0700");
		expect(() => setEnterpriseSecurityPreference(true, p2)).toThrow(/0700/);
	});

	test("rejects extra keys, non-object JSON, bad version, and invalid updatedAt in activation state", () => {
		const root = makeTempDir("gen064-act-schema-");
		const entDir = join(root, "enterprise");
		mkdirSync(entDir, { mode: 0o700 });
		const filePath = join(entDir, "activation.json");

		for (const payload of [
			"[]",
			"null",
			JSON.stringify({ version: 2, enabled: true, updatedAt: new Date().toISOString() }),
			JSON.stringify({ version: 1, enabled: true, updatedAt: "not-a-date" }),
			JSON.stringify({ version: 1, enabled: true, updatedAt: new Date().toISOString(), extra: true }),
		]) {
			writeFileSync(filePath, payload, { mode: 0o600 });
			chmodSync(filePath, 0o600);
			const res = readEnterpriseSecurityPreference(filePath);
			expect(res.configured).toBe(true);
			expect(res.enabled).toBe(false);
			expect(res.error).toBeTruthy();
		}
	});
});
