import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNakataHomeStorage } from "../compat/nakata-storage.ts";
import { clearTokens, getValidAccessToken, loadTokens, saveTokens } from "./store.ts";

const token = { access_token: "fixture-token", refresh_token: "fixture-refresh", expires_at: 1000 };

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nakata-auth-sibling-"));
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	const canonical = join(home, ".nakata");
	return { root, home, canonical, path: join(canonical, "auth.json"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("real compatibility migration: save, read, refresh and clear canonical owner-only auth", async () => {
	const f = fixture();
	try {
		expect(ensureNakataHomeStorage(f.home).status).toBe("created");
		expect(lstatSync(join(f.home, ".svelka")).isSymbolicLink()).toBe(true);
		saveTokens(token, f.home);
		expect(loadTokens(f.home)).toEqual(token);
		expect(lstatSync(f.canonical).mode & 0o777).toBe(0o700);
		expect(lstatSync(f.path).mode & 0o777).toBe(0o600);
		const now = 100_000;
		expect(await getValidAccessToken({
			home: f.home, now,
			refresh: async (refresh) => {
				expect(refresh).toBe(token.refresh_token);
				return { access_token: "refreshed-fixture", expires_in: 3600 };
			},
		})).toBe("refreshed-fixture");
		expect(loadTokens(f.home)).toEqual({ access_token: "refreshed-fixture", refresh_token: token.refresh_token, expires_at: now + 3_600_000 });
		expect(lstatSync(f.path).mode & 0o777).toBe(0o600);
		expect(readdirSync(f.canonical)).toEqual(["auth.json"]);
		clearTokens(f.home);
		expect(loadTokens(f.home)).toBeNull();
		expect(existsSync(f.path)).toBe(false);
		expect(lstatSync(join(f.home, ".svelka")).isSymbolicLink()).toBe(true);
	} finally { f.cleanup(); }
});

test("foreign and dangling legacy symlinks fail closed without touching targets", () => {
	const f = fixture();
	try {
		const outside = join(f.root, "outside");
		mkdirSync(outside, { mode: 0o700 });
		const victim = join(outside, "auth.json");
		writeFileSync(victim, JSON.stringify(token), { mode: 0o600 });
		for (const target of [outside, join(f.root, "missing")]) {
			const alias = join(f.home, ".svelka");
			symlinkSync(target, alias);
			expect(loadTokens(f.home)).toBeNull();
			expect(() => saveTokens(token, f.home)).toThrow(/symlink/i);
			clearTokens(f.home);
			expect(readFileSync(victim, "utf8")).toBe(JSON.stringify(token));
			rmSync(alias);
		}
	} finally { f.cleanup(); }
});

test("canonical symlink chain and symlinked home ancestors fail closed", () => {
	const f = fixture();
	try {
		const outside = join(f.root, "outside");
		mkdirSync(outside, { mode: 0o700 });
		symlinkSync(outside, f.canonical);
		symlinkSync(".nakata", join(f.home, ".svelka"));
		expect(loadTokens(f.home)).toBeNull();
		expect(() => saveTokens(token, f.home)).toThrow(/symlink/i);
		clearTokens(f.home);
		expect(readdirSync(outside)).toEqual([]);
		rmSync(f.canonical);
		mkdirSync(f.canonical, { mode: 0o700 });
		saveTokens(token, f.home);
		const parentAlias = join(f.root, "alias");
		symlinkSync(f.root, parentAlias);
		const foreignHome = join(parentAlias, "home");
		expect(loadTokens(foreignHome)).toBeNull();
		expect(() => saveTokens(token, foreignHome)).toThrow(/symlink/i);
		clearTokens(foreignHome);
		expect(loadTokens(f.home)).toEqual(token);
	} finally { f.cleanup(); }
});

test("symlinked auth leaf is never followed or overwritten through a valid sibling alias", () => {
	const f = fixture();
	try {
		ensureNakataHomeStorage(f.home);
		const victim = join(f.root, "victim.json");
		writeFileSync(victim, JSON.stringify(token), { mode: 0o600 });
		symlinkSync(victim, f.path);
		expect(loadTokens(f.home)).toBeNull();
		expect(() => saveTokens(token, f.home)).toThrow(/symlink|non-regular/i);
		expect(lstatSync(f.path).isSymbolicLink()).toBe(true);
		clearTokens(f.home); // unlinking the leaf itself is safe; never touch its target.
		expect(readFileSync(victim, "utf8")).toBe(JSON.stringify(token));
		expect(existsSync(f.path)).toBe(false);
	} finally { f.cleanup(); }
});

test("FIFO leaf is rejected without opening or removing it", () => {
	const f = fixture();
	try {
		ensureNakataHomeStorage(f.home);
		expect(spawnSync("mkfifo", [f.path]).status).toBe(0);
		expect(loadTokens(f.home)).toBeNull();
		expect(() => saveTokens(token, f.home)).toThrow(/non-regular/i);
		clearTokens(f.home);
		expect(lstatSync(f.path).isFIFO()).toBe(true);
	} finally { f.cleanup(); }
});

test("rejects insecure modes, oversized bytes and control-corrupted token JSON", () => {
	const f = fixture();
	try {
		ensureNakataHomeStorage(f.home);
		saveTokens(token, f.home);
		for (const mode of [0o640, 0o604, 0o660]) {
			chmodSync(f.path, mode);
			expect(loadTokens(f.home)).toBeNull();
			expect(() => saveTokens(token, f.home)).toThrow();
		}
		chmodSync(f.path, 0o600);
		for (const contents of [
			JSON.stringify(token) + " ".repeat(256 * 1024),
			JSON.stringify({ ...token, access_token: "bad\u0000token" }),
			JSON.stringify({ ...token, refresh_token: "bad\nrefresh" }),
			`${JSON.stringify(token)}\u0000`,
		]) {
			writeFileSync(f.path, contents);
			expect(loadTokens(f.home)).toBeNull();
		}
		expect(() => saveTokens({ ...token, access_token: "界".repeat(65536), refresh_token: "界".repeat(65536) }, f.home)).toThrow(/oversized/i);
	} finally { f.cleanup(); }
});
