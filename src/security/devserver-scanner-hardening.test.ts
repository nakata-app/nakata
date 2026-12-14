import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DevServerInfo,
	detectDevProfile,
	safeProjectEnv,
	startDevServer,
	waitForPort,
} from "./devserver.ts";
import type { ExtractResult } from "./extractor.ts";
import type { HermesResult } from "./hermes.ts";
import {
	defaultScanDir,
	runSecurityScan,
	type ScanDependencies,
	safeName,
	validateLiveTargetUrl,
} from "./scanner.ts";
import type { SourceScanResult } from "./source.ts";

const tempDirs: string[] = [];
const activeServers: Server[] = [];
const activeDevServers: DevServerInfo[] = [];
const trackedPids: number[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function startLocalHttpServer(
	handler: RequestListener,
): Promise<{ server: Server; port: number }> {
	return new Promise((resolve, reject) => {
		const server = createServer(handler);
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			activeServers.push(server);
			const addr = server.address() as AddressInfo;
			resolve({ server, port: addr.port });
		});
	});
}

async function getUnusedLocalPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	return !isPidAlive(pid);
}

async function waitForFileContent(path: string, timeoutMs: number): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) {
			const content = readFileSync(path, "utf8").trim();
			if (content.length > 0) return content;
		}
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	return null;
}

function makeMockSourceResult(overrides: Partial<SourceScanResult> = {}): SourceScanResult {
	return {
		findings: 2,
		coverage: "12/12 files",
		costUsd: 0.14,
		reportPath: "",
		dryRun: false,
		...overrides,
	} as SourceScanResult;
}

function makeMockExtractResult(overrides: Partial<ExtractResult> = {}): ExtractResult {
	return {
		framework: "nextjs",
		routes: [{ method: "GET", path: "/api/health", file: "src/app/api/health/route.ts" }],
		authPatterns: ["bearer"],
		vulnHints: ["ssrf"],
		...overrides,
	};
}

function makeMockHermesResult(overrides: Partial<HermesResult> = {}): HermesResult {
	return {
		findings: 1,
		skipped: 0,
		appType: "nextjs",
		reportMd: "### Live Finding\nConfirmed reflected header.",
		reportJson: { findings: 1 },
		rawOutput: "ok",
		reportPath: "/tmp/live-report.md",
		...overrides,
	};
}

afterEach(async () => {
	while (activeDevServers.length > 0) {
		const srv = activeDevServers.pop();
		try {
			srv?.kill();
		} catch {
			/* ignore */
		}
	}
	while (trackedPids.length > 0) {
		const pid = trackedPids.pop();
		if (pid !== undefined && isPidAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* ignore */
			}
		}
	}
	while (activeServers.length > 0) {
		const server = activeServers.pop();
		if (server) {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("devserver — detectDevProfile", () => {
	test("detects wrangler dev script profile", () => {
		const dir = createTempDir("devprofile-wrangler-");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "wrangler dev" } }));
		const profile = detectDevProfile(dir);
		expect(profile).not.toBeNull();
		expect(profile?.port).toBe(8787);
		expect(profile?.command).toBe(process.execPath);
		expect(profile?.args).toEqual(["run", "dev"]);
		expect(profile?.readyPattern?.test("Ready on http://localhost:8787")).toBe(true);
	});

	test("detects next dev script profile", () => {
		const dir = createTempDir("devprofile-next-");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
		const profile = detectDevProfile(dir);
		expect(profile?.port).toBe(3000);
		expect(profile?.readyPattern?.test("Ready in 420ms")).toBe(true);
	});

	test("detects vite dev script profile", () => {
		const dir = createTempDir("devprofile-vite-");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite --host" } }));
		const profile = detectDevProfile(dir);
		expect(profile?.port).toBe(5173);
		expect(profile?.readyPattern?.test("  Local:   http://localhost:5173/")).toBe(true);
	});

	test("detects bun, node, and ts-node dev scripts on port 3000 without readyPattern", () => {
		for (const script of ["bun run index.ts", "node server.js", "ts-node src/server.ts"]) {
			const dir = createTempDir("devprofile-runtime-");
			writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: script } }));
			const profile = detectDevProfile(dir);
			expect(profile?.port).toBe(3000);
			expect(profile?.readyPattern).toBeUndefined();
		}
	});

	test("returns null when package.json is missing, empty dev, or unrecognized command", () => {
		const missingDir = createTempDir("devprofile-missing-");
		expect(detectDevProfile(missingDir)).toBeNull();

		const emptyDevDir = createTempDir("devprofile-empty-");
		writeFileSync(join(emptyDevDir, "package.json"), JSON.stringify({ scripts: { dev: "" } }));
		expect(detectDevProfile(emptyDevDir)).toBeNull();

		const unknownDir = createTempDir("devprofile-unknown-");
		writeFileSync(
			join(unknownDir, "package.json"),
			JSON.stringify({ scripts: { dev: "python3 -m http.server" } }),
		);
		expect(detectDevProfile(unknownDir)).toBeNull();
	});

	test("refuses symlinked package.json", () => {
		const outsideDir = createTempDir("devprofile-outside-");
		const externalPkg = join(outsideDir, "package.json");
		writeFileSync(externalPkg, JSON.stringify({ scripts: { dev: "vite" } }));

		const projectDir = createTempDir("devprofile-symlink-");
		symlinkSync(externalPkg, join(projectDir, "package.json"));

		expect(detectDevProfile(projectDir)).toBeNull();
	});

	test("refuses oversized package.json exceeding 1 MiB", () => {
		const dir = createTempDir("devprofile-oversized-");
		const padding = "x".repeat(1024 * 1024 + 32);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "vite" }, padding }),
		);
		expect(detectDevProfile(dir)).toBeNull();
	});

	test("accepts regular package.json right under 1 MiB limit", () => {
		const dir = createTempDir("devprofile-under1m-");
		const padding = "a".repeat(1024 * 1024 - 128);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "vite" }, padding }),
		);
		const profile = detectDevProfile(dir);
		expect(profile?.port).toBe(5173);
	});

	test("refuses array, null, primitive, and malformed JSON package.json", () => {
		for (const payload of ["[]", "null", '"hello"', "123", "{not-json"]) {
			const dir = createTempDir("devprofile-badjson-");
			writeFileSync(join(dir, "package.json"), payload);
			expect(detectDevProfile(dir)).toBeNull();
		}
	});

	test("refuses directory at package.json path", () => {
		const dir = createTempDir("devprofile-dirpkg-");
		mkdirSync(join(dir, "package.json"));
		expect(detectDevProfile(dir)).toBeNull();
	});
});

describe("devserver — safeProjectEnv", () => {
	test("strips sensitive credentials and preserves allowlisted keys while forcing NODE_ENV=development", () => {
		const keysToManage = [
			"ANTHROPIC_API_KEY",
			"OPENAI_API_KEY",
			"AWS_SECRET_ACCESS_KEY",
			"GITHUB_TOKEN",
			"DATABASE_URL",
			"NODE_ENV",
		] as const;
		const backup = new Map<string, string | undefined>();
		for (const k of keysToManage) backup.set(k, process.env[k]);

		try {
			process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
			process.env.OPENAI_API_KEY = "sk-openai-secret";
			process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
			process.env.GITHUB_TOKEN = "ghp_secret";
			process.env.DATABASE_URL = "postgres://user:pass@db.local/prod";
			process.env.NODE_ENV = "production";

			const env = safeProjectEnv();
			expect(env.NODE_ENV).toBe("development");
			expect(env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(env.OPENAI_API_KEY).toBeUndefined();
			expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(env.GITHUB_TOKEN).toBeUndefined();
			expect(env.DATABASE_URL).toBeUndefined();
			if (typeof process.env.PATH === "string") {
				expect(env.PATH).toBe(process.env.PATH);
			}
			if (typeof process.env.HOME === "string") {
				expect(env.HOME).toBe(process.env.HOME);
			}
		} finally {
			for (const [k, v] of backup.entries()) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});

describe("devserver — waitForPort", () => {
	test("does not follow HTTP 302 redirect (closes localhost SSRF trap)", async () => {
		let trapHits = 0;
		const trap = await startLocalHttpServer((_req, res) => {
			trapHits += 1;
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("secret-metadata");
		});

		const redirector = await startLocalHttpServer((_req, res) => {
			res.writeHead(302, {
				Location: `http://127.0.0.1:${trap.port}/ssrf`,
			});
			res.end();
		});

		const ready = await waitForPort(redirector.port, 2_000);
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(ready).toBe(true);
		expect(trapHits).toBe(0);
	});

	test("treats 307 redirect and 500 server error as listening without following redirects", async () => {
		let trapHits = 0;
		const trap = await startLocalHttpServer((_req, res) => {
			trapHits += 1;
			res.writeHead(200);
			res.end("nope");
		});

		const redir307 = await startLocalHttpServer((_req, res) => {
			res.writeHead(307, { Location: `http://127.0.0.1:${trap.port}/secret` });
			res.end();
		});
		const err500 = await startLocalHttpServer((_req, res) => {
			res.writeHead(500);
			res.end("boom");
		});

		expect(await waitForPort(redir307.port, 2_000)).toBe(true);
		expect(await waitForPort(err500.port, 2_000)).toBe(true);
		expect(trapHits).toBe(0);
	});

	test("returns false immediately when AbortSignal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const started = Date.now();
		const ready = await waitForPort(1, 10_000, controller.signal);
		expect(ready).toBe(false);
		expect(Date.now() - started).toBeLessThan(200);
	});

	test("aborts promptly during retry sleep without waiting for timeoutMs", async () => {
		const unusedPort = await getUnusedLocalPort();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 60);
		const started = Date.now();
		try {
			const ready = await waitForPort(unusedPort, 10_000, controller.signal);
			const elapsed = Date.now() - started;
			expect(ready).toBe(false);
			expect(elapsed).toBeLessThan(800);
		} finally {
			clearTimeout(timer);
		}
	});

	test("returns false promptly on closed port with short timeout", async () => {
		const unusedPort = await getUnusedLocalPort();
		const started = Date.now();
		const ready = await waitForPort(unusedPort, 160);
		const elapsed = Date.now() - started;
		expect(ready).toBe(false);
		expect(elapsed).toBeLessThan(1_000);
	});

	test("rejects invalid port numbers cleanly", async () => {
		expect(await waitForPort(0, 500)).toBe(false);
		expect(await waitForPort(-1, 500)).toBe(false);
		expect(await waitForPort(70_000, 500)).toBe(false);
		expect(await waitForPort(Number.NaN, 500)).toBe(false);
	});
});

describe("devserver — startDevServer lifecycle", () => {
	test("returns null when project has no recognized dev script", async () => {
		const dir = createTempDir("startdev-none-");
		expect(await startDevServer(dir)).toBeNull();
	});

	test("returns null promptly for fast-exiting child without unhandled errors", async () => {
		const dir = createTempDir("startdev-fastexit-");
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "bun -e 'process.exit(1)' # vite" } }),
		);
		const started = Date.now();
		const info = await startDevServer(dir);
		expect(info).toBeNull();
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("starts ready-pattern dev server, drains verbose output, and kill() is idempotent", async () => {
		const dir = createTempDir("startdev-ready-");
		writeFileSync(
			join(dir, "server.ts"),
			[
				'console.log("  Local:   http://localhost:5173/");',
				'setInterval(() => console.log("tick"), 100);',
			].join("\n"),
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "bun run server.ts --tag vite" } }),
		);

		const info = await startDevServer(dir);
		expect(info).not.toBeNull();
		if (info) activeDevServers.push(info);
		expect(info?.port).toBe(5173);
		expect(info?.url).toBe("http://127.0.0.1:5173");

		expect(() => info?.kill()).not.toThrow();
		expect(() => info?.kill()).not.toThrow();
	});

	test("kill() terminates entire process group including spawned grandchild", async () => {
		const dir = createTempDir("startdev-pgroup-");
		const pidFile = join(dir, "grandchild.pid");
		writeFileSync(
			join(dir, "grandchild.ts"),
			"setInterval(() => {}, 10_000);",
		);
		writeFileSync(
			join(dir, "server.ts"),
			[
				'import { spawn } from "node:child_process";',
				'import { writeFileSync } from "node:fs";',
				`const gc = spawn(process.execPath, ["run", ${JSON.stringify(join(dir, "grandchild.ts"))}], { stdio: "ignore" });`,
				`writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
				'console.log("  Local:   http://localhost:5173/");',
				"setInterval(() => {}, 10_000);",
			].join("\n"),
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "bun run server.ts --mode vite" } }),
		);

		const info = await startDevServer(dir);
		expect(info).not.toBeNull();
		if (info) activeDevServers.push(info);

		const rawPid = await waitForFileContent(pidFile, 3_000);
		expect(rawPid).not.toBeNull();
		const grandchildPid = Number(rawPid);
		expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
		trackedPids.push(grandchildPid);
		expect(isPidAlive(grandchildPid)).toBe(true);

		info?.kill();
		const exited = await waitForPidExit(grandchildPid, 4_000);
		expect(exited).toBe(true);
	});

	test("kill() escalates to SIGKILL when process group ignores SIGTERM", async () => {
		const dir = createTempDir("startdev-sigkill-");
		const pidFile = join(dir, "stubborn.pid");
		writeFileSync(
			join(dir, "stubborn.ts"),
			[
				'import { writeFileSync } from "node:fs";',
				'process.on("SIGTERM", () => {});',
				`writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
				'console.log("  Local:   http://localhost:5173/");',
				"setInterval(() => {}, 10_000);",
			].join("\n"),
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ scripts: { dev: "bun run stubborn.ts --mode vite" } }),
		);

		const info = await startDevServer(dir);
		expect(info).not.toBeNull();
		if (info) activeDevServers.push(info);

		const rawPid = await waitForFileContent(pidFile, 3_000);
		expect(rawPid).not.toBeNull();
		const stubbornPid = Number(rawPid);
		trackedPids.push(stubbornPid);
		expect(isPidAlive(stubbornPid)).toBe(true);

		info?.kill();
		const exited = await waitForPidExit(stubbornPid, 4_000);
		expect(exited).toBe(true);
	});
});

describe("scanner — safeName & defaultScanDir", () => {
	test("maps dot-only, hyphen-only, and empty names to project fallback", () => {
		expect(safeName("..")).toBe("project");
		expect(safeName(".")).toBe("project");
		expect(safeName("...")).toBe("project");
		expect(safeName("---")).toBe("project");
		expect(safeName(".-.-.")).toBe("project");
		expect(safeName("")).toBe("project");
	});

	test("strips leading/trailing dots and hyphens and neutralizes path traversal", () => {
		expect(safeName(".env")).toBe("env");
		expect(safeName(".hidden")).toBe("hidden");
		expect(safeName("../../etc/passwd")).toBe("etc-passwd");
		expect(safeName("..my-repo..")).toBe("my-repo");
	});

	test("caps length at 64 chars without leaving trailing dots or hyphens", () => {
		const longName = "a".repeat(200);
		expect(safeName(longName)).toHaveLength(64);

		const trailingDotAfterCap = `${"a".repeat(63)}....b`;
		const capped = safeName(trailingDotAfterCap);
		expect(capped.length).toBeLessThanOrEqual(64);
		expect(capped.endsWith(".")).toBe(false);
		expect(capped.endsWith("-")).toBe(false);
		expect(capped).toBe("a".repeat(63));
	});

	test("preserves normal safe names", () => {
		expect(safeName("nakata-cli_v1.2")).toBe("nakata-cli_v1.2");
	});

	test("defaultScanDir builds safe path under ~/.svelka/security with hash suffix", () => {
		const dir = defaultScanDir("/tmp/projects/.hidden");
		expect(dir.startsWith(join(homedir(), ".svelka", "security", "hidden-"))).toBe(true);
		expect(dir.includes("..")).toBe(false);
	});
});

describe("scanner — validateLiveTargetUrl", () => {
	test("accepts local http and remote https URLs", () => {
		expect(validateLiveTargetUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
		expect(validateLiveTargetUrl("http://localhost:8787/api/v1")).toBe("http://localhost:8787/api/v1");
		expect(validateLiveTargetUrl("https://example.test/app?page=1")).toBe("https://example.test/app?page=1");
	});

	test("rejects non-http/https schemes", () => {
		expect(() => validateLiveTargetUrl("file:///etc/passwd")).toThrow(/protocol/i);
		expect(() => validateLiveTargetUrl("javascript:alert(1)")).toThrow(/protocol/i);
		expect(() => validateLiveTargetUrl("ftp://example.test/file")).toThrow(/protocol/i);
		expect(() => validateLiveTargetUrl("data:text/html,<script>1</script>")).toThrow(/protocol/i);
	});

	test("rejects embedded username/password credentials", () => {
		expect(() => validateLiveTargetUrl("https://user:pass@example.test")).toThrow(/credentials/i);
		expect(() => validateLiveTargetUrl("http://token@127.0.0.1:3000")).toThrow(/credentials/i);
		expect(() => validateLiveTargetUrl("https://:secret@example.test")).toThrow(/credentials/i);
		expect(() => validateLiveTargetUrl("https://:@example.test")).toThrow(/credentials/i);
	});

	test("rejects NUL and ASCII control characters", () => {
		expect(() => validateLiveTargetUrl("http://127.0.0.1:3000/\0")).toThrow(/control/i);
		expect(() => validateLiveTargetUrl("http://127.0.0.1:3000/\nX-Injected: 1")).toThrow(/control/i);
		expect(() => validateLiveTargetUrl("https://example.test/\r\nfoo")).toThrow(/control/i);
		expect(() => validateLiveTargetUrl("https://example.test/\tbar")).toThrow(/control/i);
	});

	test("rejects malformed or empty URLs", () => {
		expect(() => validateLiveTargetUrl("")).toThrow(/valid http/i);
		expect(() => validateLiveTargetUrl("   ")).toThrow(/valid http/i);
		expect(() => validateLiveTargetUrl("not a url")).toThrow(/valid http/i);
		expect(() => validateLiveTargetUrl("http://")).toThrow(/valid http/i);
	});
});

describe("scanner — runSecurityScan hardening", () => {
	test("refuses symlinked outputDir before running source scan", async () => {
		const root = createTempDir("scan-symdir-");
		const realTarget = join(root, "real-target");
		mkdirSync(realTarget);
		const linkOut = join(root, "symlink-out");
		symlinkSync(realTarget, linkOut);

		let sourceCalled = false;
		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => {
				sourceCalled = true;
				return makeMockSourceResult();
			},
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		await expect(
			runSecurityScan({ projectDir: root, outputDir: linkOut }, deps),
		).rejects.toThrow(/symlink or non-directory/i);
		expect(sourceCalled).toBe(false);
		expect(readdirSync(realTarget)).toEqual([]);
	});

	test("refuses non-directory regular file as outputDir", async () => {
		const root = createTempDir("scan-filedir-");
		const fileOut = join(root, "not-a-dir");
		writeFileSync(fileOut, "sentinel");

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult(),
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		await expect(
			runSecurityScan({ projectDir: root, outputDir: fileOut }, deps),
		).rejects.toThrow(/symlink or non-directory/i);
		expect(readFileSync(fileOut, "utf8")).toBe("sentinel");
	});

	test("refuses symlinked report.md and leaves symlink target untouched", async () => {
		const root = createTempDir("scan-symreport-");
		const outDir = join(root, "out");
		mkdirSync(outDir);
		const victim = join(root, "victim.txt");
		writeFileSync(victim, "DO-NOT-CLOBBER");
		symlinkSync(victim, join(outDir, "report.md"));

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult(),
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		await expect(
			runSecurityScan({ projectDir: root, outputDir: outDir }, deps),
		).rejects.toThrow(/symlink or non-regular/i);
		expect(readFileSync(victim, "utf8")).toBe("DO-NOT-CLOBBER");
		expect(readdirSync(outDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	test("writes report.md atomically with 0o600 permissions and no leftover temp files", async () => {
		const root = createTempDir("scan-atomic-");
		const outDir = join(root, "out");
		const sourceReport = join(root, "source.md");
		writeFileSync(sourceReport, "## Findings\n- Low severity note");

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult({ reportPath: sourceReport }),
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		const result = await runSecurityScan({ projectDir: root, outputDir: outDir }, deps);
		const stat = lstatSync(result.reportPath);
		expect(stat.isFile()).toBe(true);
		expect(stat.isSymbolicLink()).toBe(false);
		expect(stat.mode & 0o777).toBe(0o600);
		expect(readdirSync(outDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		expect(readFileSync(result.reportPath, "utf8")).toContain("Low severity note");
	});

	test("falls back cleanly when source.reportPath is a symlink (no secret leak)", async () => {
		const root = createTempDir("scan-symsource-");
		const outDir = join(root, "out");
		const secretFile = join(root, "secret.txt");
		writeFileSync(secretFile, "TOP_SECRET_DO_NOT_INCLUDE");
		const symSourceReport = join(root, "source-link.md");
		symlinkSync(secretFile, symSourceReport);

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult({ reportPath: symSourceReport }),
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		const result = await runSecurityScan({ projectDir: root, outputDir: outDir }, deps);
		const report = readFileSync(result.reportPath, "utf8");
		expect(report).not.toContain("TOP_SECRET_DO_NOT_INCLUDE");
		expect(report).toContain(`Full report: ${symSourceReport}`);
	});

	test("falls back cleanly when source.reportPath exceeds 4 MiB limit", async () => {
		const root = createTempDir("scan-bigsource-");
		const outDir = join(root, "out");
		const hugeSource = join(root, "huge.md");
		writeFileSync(hugeSource, Buffer.alloc(4 * 1024 * 1024 + 64, 0x41));

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult({ reportPath: hugeSource }),
			runHermes: async () => makeMockHermesResult(),
			startDevServer: async () => null,
		};

		const result = await runSecurityScan({ projectDir: root, outputDir: outDir }, deps);
		const report = readFileSync(result.reportPath, "utf8");
		expect(report).toContain(`Full report: ${hugeSource}`);
		expect(report.length).toBeLessThan(10_000);
	});

	test("calls devServer.kill() in finally even when runHermes throws", async () => {
		const root = createTempDir("scan-finally-");
		const outDir = join(root, "out");
		let killCount = 0;

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult(),
			runHermes: async () => {
				throw new Error("hermes crashed");
			},
			startDevServer: async () => ({
				url: "http://127.0.0.1:3000",
				port: 3000,
				kill: () => {
					killCount += 1;
				},
			}),
		};

		await expect(
			runSecurityScan({ projectDir: root, outputDir: outDir, live: true }, deps),
		).rejects.toThrow("hermes crashed");
		expect(killCount).toBe(1);
	});

	test("rejects invalid live targetUrl before running source scan or Hermes", async () => {
		const root = createTempDir("scan-badurl-");
		const outDir = join(root, "out");
		let sourceCalled = false;
		let hermesCalled = false;

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => {
				sourceCalled = true;
				return makeMockSourceResult();
			},
			runHermes: async () => {
				hermesCalled = true;
				return makeMockHermesResult();
			},
			startDevServer: async () => null,
		};

		await expect(
			runSecurityScan(
				{ projectDir: root, outputDir: outDir, live: true, targetUrl: "file:///etc/passwd" },
				deps,
			),
		).rejects.toThrow(/protocol/i);
		expect(sourceCalled).toBe(false);
		expect(hermesCalled).toBe(false);
		expect(existsSync(outDir)).toBe(false);
	});

	test("completes valid dry-run scan without invoking dev server or Hermes", async () => {
		const root = createTempDir("scan-dryrun-");
		const outDir = join(root, "out");
		let hermesCalled = false;
		let devServerCalled = false;

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult({ findings: 0, dryRun: true, costUsd: null }),
			runHermes: async () => {
				hermesCalled = true;
				return makeMockHermesResult();
			},
			startDevServer: async () => {
				devServerCalled = true;
				return null;
			},
		};

		const result = await runSecurityScan(
			{ projectDir: root, outputDir: outDir, live: true, dryRun: true },
			deps,
		);
		expect(hermesCalled).toBe(false);
		expect(devServerCalled).toBe(false);
		expect(result.hermes).toBeNull();
		expect(result.summary).toContain("Dry-run: inputs were checked");
		expect(readFileSync(result.reportPath, "utf8")).toContain("Preflight completed");
	});

	test("completes valid mocked live scan with explicit local targetUrl", async () => {
		const root = createTempDir("scan-live-ok-");
		const outDir = join(root, "out");
		const sourceReport = join(root, "src-report.md");
		writeFileSync(sourceReport, "Source summary body");
		let capturedTarget = "";

		const deps: ScanDependencies = {
			extractProject: () => makeMockExtractResult(),
			runSourceScan: async () => makeMockSourceResult({ reportPath: sourceReport }),
			runHermes: async (cfg) => {
				capturedTarget = cfg.target;
				return makeMockHermesResult();
			},
			startDevServer: async () => null,
		};

		const result = await runSecurityScan(
			{
				projectDir: root,
				outputDir: outDir,
				live: true,
				targetUrl: "http://127.0.0.1:3000",
			},
			deps,
		);
		expect(capturedTarget).toBe("http://127.0.0.1:3000");
		expect(result.hermes?.findings).toBe(1);
		expect(result.summary).toContain("Live validation: 1 finding(s), 0 below threshold");
		const report = readFileSync(result.reportPath, "utf8");
		expect(report).toContain("- Live target: http://127.0.0.1:3000");
		expect(report).toContain("Source summary body");
		expect(report).toContain("Confirmed reflected header.");
	});
});
