import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../scripts/svelka-lock");
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "svelka-lock-test-"));
	roots.push(root);
	const registry = join(root, "locks.json");
	const flock = join(root, "locks.flock");
	const target = join(root, "target.txt");
	writeFileSync(target, "x");
	return { registry, flock, target };
}

function run(args: string[], env: Record<string, string>) {
	const proc = Bun.spawnSync(["bash", script, ...args], {
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: proc.exitCode,
		out: proc.stdout.toString(),
		err: proc.stderr.toString(),
	};
}

function envFor(f: ReturnType<typeof fixture>, holder: string, pid = process.pid) {
	return {
		SVELKA_LOCK_REGISTRY: f.registry,
		SVELKA_LOCK_FLOCK: f.flock,
		SVELKA_PEER: holder,
		SVELKA_PEER_PID: String(pid),
	};
}

test("same owner reacquires idempotently while a second owner is blocked", () => {
	const f = fixture();
	const alpha = envFor(f, "alpha");
	expect(run(["acquire", f.target], alpha).out).toContain("LOCKED");
	expect(run(["acquire", f.target], alpha).out).toContain("ALREADY HELD");
	const beta = run(["acquire", f.target], envFor(f, "beta"));
	expect(beta.code).not.toBe(0);
	expect(beta.err).toContain("TUTUK");
	expect(run(["release", f.target], alpha).out).toContain("RELEASED");
});

test("pid 1 cannot own a peer lock", () => {
	const f = fixture();
	const result = run(["acquire", f.target], envFor(f, "bad", 1));
	expect(result.code).not.toBe(0);
	expect(result.err).toContain("must be > 1");
});

test("legacy pid-1 locks are pruned", () => {
	const f = fixture();
	writeFileSync(
		f.registry,
		JSON.stringify({ locks: { [f.target]: { holder: "legacy", pid: 1, token: "old" } } }),
	);
	const result = run(["list"], envFor(f, "observer"));
	expect(result.code).toBe(0);
	expect(result.out).toContain("PRUNED stale");
	expect(result.out).toContain("(bos)");
	expect(JSON.parse(readFileSync(f.registry, "utf8")).locks).toEqual({});
});

test("tokens-free release cannot remove another live owner's lock", () => {
	const f = fixture();
	const alpha = envFor(f, "alpha");
	expect(run(["acquire", f.target], alpha).code).toBe(0);
	const beta = run(["release", f.target], envFor(f, "beta"));
	expect(beta.code).not.toBe(0);
	expect(beta.err).toContain("release refused");
	expect(run(["release", f.target], alpha).code).toBe(0);
});
