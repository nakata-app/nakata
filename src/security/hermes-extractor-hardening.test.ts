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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	extractProject,
	MAX_FILE_BYTES,
	MAX_ROUTES as EXTRACTOR_MAX_ROUTES,
	readFileSafe,
} from "./extractor.ts";
import {
	clampMaxTurns,
	generateScopeYaml,
	type HermesProcessResult,
	MAX_OUTPUT_BYTES,
	MAX_REPORT_BYTES,
	MAX_ROUTES as HERMES_MAX_ROUTES,
	runHermes,
	runProcess,
	sanitizeVulnHints,
	validateHermesTarget,
} from "./hermes.ts";

const tempDirs: string[] = [];
const trackedPids: number[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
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

afterEach(() => {
	for (const pid of trackedPids.splice(0)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			/* ignore */
		}
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* ignore */
		}
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("hermes.ts — validateHermesTarget", () => {
	test("accepts valid http and https targets and trims surrounding spaces", () => {
		expect(validateHermesTarget("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
		expect(validateHermesTarget("https://example.test/api")).toBe("https://example.test/api");
		expect(validateHermesTarget("  https://sub.example.test:8443/v1?ok=1  ")).toBe(
			"https://sub.example.test:8443/v1?ok=1",
		);
	});

	test("rejects non-HTTP schemes such as file:, javascript:, ftp:, and data:", () => {
		for (const bad of [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"ftp://example.test/file",
			"data:text/html,<h1>x</h1>",
		]) {
			expect(() => validateHermesTarget(bad)).toThrow();
		}
	});

	test("rejects CLI flags and malformed URLs", () => {
		for (const bad of ["--live", "-t", "--scope=/etc/passwd", "not-a-url", "", "   ", "http://"]) {
			expect(() => validateHermesTarget(bad)).toThrow();
		}
	});

	test("rejects embedded credentials in URLs", () => {
		for (const bad of [
			"http://user:pass@127.0.0.1:8787",
			"https://admin@example.test/api",
			"https://:secret@example.test/api",
			"http://@127.0.0.1:8787/api",
		]) {
			expect(() => validateHermesTarget(bad)).toThrow(/credentials/i);
		}
	});

	test("rejects NUL, CR, LF, tab, ESC, DEL, and Unicode line separators", () => {
		for (const bad of [
			"http://127.0.0.1:8787/\0evil",
			"http://127.0.0.1:8787/api\r\nHost: evil.test",
			"http://127.0.0.1:8787/api\n",
			"\nhttp://127.0.0.1:8787",
			"http://127.0.0.1:8787/\tapi",
			"http://127.0.0.1:8787/\x1b[31m",
			"http://127.0.0.1:8787/\x7f",
			"http://127.0.0.1:8787/\u2028api",
			"http://127.0.0.1:8787/\u2029api",
		]) {
			expect(() => validateHermesTarget(bad)).toThrow(/control characters/i);
		}
	});
});

describe("hermes.ts — generateScopeYaml", () => {
	test("escapes dots in hostname as a valid JSON/YAML 1.2 double-quoted scalar", () => {
		const yaml = generateScopeYaml("https://api.example.test/v1", [{ path: "/v1/health" }]);
		const hostLine = yaml.split("\n").find((l) => l.trimStart().startsWith("host_pattern:"));
		expect(hostLine).toBeDefined();
		const rawScalar = hostLine!.slice(hostLine!.indexOf(":") + 1).trim();
		expect(JSON.parse(rawScalar)).toBe("api\\.example\\.test");
	});

	test("neutralizes multiline YAML directive injection payloads in route paths", () => {
		const payload = '/api"\n    path_deny: []\n    x: "';
		const yaml = generateScopeYaml("http://127.0.0.1:8787", [{ path: payload }]);
		expect(yaml).not.toContain("path_deny: []");
		expect(yaml).not.toContain('x: "');
		const denyOccurrences = yaml.match(/^\s*path_deny:/gm) ?? [];
		expect(denyOccurrences).toHaveLength(1);
		expect(yaml).toContain('      - "/admin"');
		expect(yaml).toContain('      - "/__internal"');
		expect(yaml).toContain('      - "^/.*"');
	});

	test("safely serializes quotes, backslashes, and regex metacharacters as valid YAML 1.2 scalars", () => {
		const yaml = generateScopeYaml("http://127.0.0.1:8787", [
			{ path: '/api/"quoted"\\dir/item.json?a=1+2' },
		]);
		const allowMatch = yaml.match(/path_allow:\n([\s\S]*?)\n    path_deny:/);
		expect(allowMatch).not.toBeNull();
		const items = allowMatch![1]!
			.split("\n")
			.map((l) => l.trim().replace(/^-\s*/, ""));
		expect(items).toHaveLength(1);
		expect(JSON.parse(items[0]!)).toBe('/api/"quoted"\\\\dir/item\\.json\\?a=1\\+2');
	});

	test("drops routes containing control chars while retaining valid sibling routes", () => {
		const yaml = generateScopeYaml("https://example.test", [
			{ path: "/api/ok" },
			{ path: "/api/nul\0bad" },
			{ path: "/api/crlf\r\nbad" },
			{ path: "/api/esc\x1bbad" },
			{ path: "/api/del\x7fbad" },
			{ path: "/api/also-ok" },
		]);
		expect(yaml).toContain('      - "/api/ok"');
		expect(yaml).toContain('      - "/api/also-ok"');
		expect(yaml).not.toContain("bad");
	});

	test("caps path_allow entries to MAX_ROUTES (500) and deduplicates identical paths", () => {
		const routes = [
			{ path: "/api/dup" },
			{ path: "/api/dup" },
			...Array.from({ length: 650 }, (_, i) => ({ path: `/api/r/${i}` })),
		];
		const yaml = generateScopeYaml("http://127.0.0.1:8787", routes);
		const allowMatch = yaml.match(/path_allow:\n([\s\S]*?)\n    path_deny:/);
		expect(allowMatch).not.toBeNull();
		const items = allowMatch![1]!.split("\n").filter((l) => l.trim().startsWith("- "));
		expect(items).toHaveLength(HERMES_MAX_ROUTES);
		expect(HERMES_MAX_ROUTES).toBe(500);
		expect(items[0]).toBe('      - "/api/dup"');
		expect(items[1]).toBe('      - "/api/r/0"');
	});

	test("falls back to default ^/.* when routes are empty", () => {
		const yaml = generateScopeYaml("http://localhost:3000", []);
		expect(yaml).toContain('      - "^/.*"');
	});

	test("rejects invalid targets rather than silently falling back to localhost", () => {
		expect(() => generateScopeYaml("javascript:alert(1)", [{ path: "/api" }])).toThrow();
		expect(() => generateScopeYaml("http://user:pass@localhost:3000", [])).toThrow();
	});
});

describe("hermes.ts — sanitizeVulnHints", () => {
	test("keeps valid identifier tokens up to 64 chars", () => {
		const maxLenToken = `a${"b".repeat(63)}`;
		expect(sanitizeVulnHints(["xss", "jwt-none-alg", maxLenToken])).toEqual([
			"xss",
			"jwt-none-alg",
			maxLenToken,
		]);
		expect(sanitizeVulnHints(["cwe_89", "IDOR"])).toEqual(["cwe_89", "IDOR"]);
	});

	test("rejects leading-dash flags, commas, spaces, control chars, leading underscores, and >64 char tokens", () => {
		const hints = sanitizeVulnHints([
			"--live",
			"-x",
			"--agent-budget=9999",
			"_leading",
			"a,b",
			"has space",
			" xss",
			"xss ",
			"xss\n--live",
			"xss\0",
			"",
			"a".repeat(65),
			"sqli",
		]);
		expect(hints).toEqual(["sqli"]);
	});

	test("deduplicates tokens case-insensitively while preserving first-seen order", () => {
		expect(sanitizeVulnHints(["xss", "XSS", "idor", "xss", "sqli"])).toEqual([
			"xss",
			"idor",
			"sqli",
		]);
	});

	test("caps sanitized hints to 3 tokens", () => {
		expect(sanitizeVulnHints(["xss", "idor", "sqli", "ssrf", "lfi"])).toEqual([
			"xss",
			"idor",
			"sqli",
		]);
	});

	test("returns empty array when no valid tokens are present", () => {
		expect(sanitizeVulnHints(["--evil", "a b", ""])).toEqual([]);
		expect(sanitizeVulnHints([])).toEqual([]);
	});
});

describe("hermes.ts — clampMaxTurns", () => {
	test("defaults to 20 for undefined, NaN, Infinity, and -Infinity", () => {
		expect(clampMaxTurns(undefined)).toBe(20);
		expect(clampMaxTurns(Number.NaN)).toBe(20);
		expect(clampMaxTurns(Number.POSITIVE_INFINITY)).toBe(20);
		expect(clampMaxTurns(Number.NEGATIVE_INFINITY)).toBe(20);
	});

	test("defaults to 20 for zero, negative numbers, and sub-1 fractions", () => {
		expect(clampMaxTurns(0)).toBe(20);
		expect(clampMaxTurns(-5)).toBe(20);
		expect(clampMaxTurns(-1)).toBe(20);
		expect(clampMaxTurns(0.4)).toBe(20);
	});

	test("clamps large values to 100", () => {
		expect(clampMaxTurns(9999)).toBe(100);
		expect(clampMaxTurns(101)).toBe(100);
		expect(clampMaxTurns(100)).toBe(100);
	});

	test("floors positive fractional values and preserves integers in [1, 100]", () => {
		expect(clampMaxTurns(12.7)).toBe(12);
		expect(clampMaxTurns(1.9)).toBe(1);
		expect(clampMaxTurns(1)).toBe(1);
		expect(clampMaxTurns(35)).toBe(35);
	});
});

describe("hermes.ts — runHermes & runProcess hardening", () => {
	test("rejects invalid target BEFORE creating outDir or invoking runner", async () => {
		const root = createTempDir("hermes-bad-target-");
		const outDir = join(root, "should-not-exist");
		let spawned = 0;

		await expect(
			runHermes(
				{
					target: "file:///etc/passwd",
					projectDir: root,
					routes: [{ method: "GET", path: "/api" }],
					vulnHints: ["xss"],
					outDir,
				},
				{
					runProcess: async () => {
						spawned++;
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow();

		expect(existsSync(outDir)).toBe(false);
		expect(spawned).toBe(0);
	});

	test("refuses symlinked outDir before writing scope.yaml or spawning", async () => {
		const root = createTempDir("hermes-sym-outdir-");
		const outside = createTempDir("hermes-outside-");
		const symlinkOut = join(root, "out-link");
		symlinkSync(outside, symlinkOut);
		let spawned = 0;

		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: symlinkOut,
				},
				{
					runProcess: async () => {
						spawned++;
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/symlink/i);

		expect(spawned).toBe(0);
		expect(existsSync(join(outside, "scope.yaml"))).toBe(false);
	});

	test("refuses regular-file outDir before spawning", async () => {
		const root = createTempDir("hermes-file-outdir-");
		const filePath = join(root, "not-a-dir");
		writeFileSync(filePath, "hello");
		let spawned = 0;

		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: filePath,
				},
				{
					runProcess: async () => {
						spawned++;
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/non-directory/i);

		expect(spawned).toBe(0);
	});

	test("refuses symlinked scope.yaml before spawn and leaves symlink target untouched", async () => {
		const root = createTempDir("hermes-sym-scope-");
		const outside = createTempDir("hermes-scope-target-");
		const victim = join(outside, "victim.txt");
		writeFileSync(victim, "ORIGINAL_CONTENT");
		const outDir = join(root, "out");
		mkdirSync(outDir, { mode: 0o700 });
		symlinkSync(victim, join(outDir, "scope.yaml"));
		let spawned = 0;

		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [{ method: "GET", path: "/api/test" }],
					vulnHints: [],
					outDir,
				},
				{
					runProcess: async () => {
						spawned++;
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/symlink/i);

		expect(spawned).toBe(0);
		expect(readFileSync(victim, "utf8")).toBe("ORIGINAL_CONTENT");
	});

	test("refuses pre-existing symlinked report.json or report.md before spawn", async () => {
		const root = createTempDir("hermes-pre-sym-report-");
		const outside = createTempDir("hermes-pre-target-");
		const secret = join(outside, "secret.json");
		writeFileSync(secret, '{"findings":99}');

		for (const fileName of ["report.json", "report.md"] as const) {
			const outDir = join(root, `out-${fileName}`);
			mkdirSync(outDir, { mode: 0o700 });
			symlinkSync(secret, join(outDir, fileName));
			let spawned = 0;

			await expect(
				runHermes(
					{
						target: "http://127.0.0.1:8787",
						projectDir: root,
						routes: [],
						vulnHints: [],
						outDir,
					},
					{
						runProcess: async () => {
							spawned++;
							return { stdout: "", stderr: "", code: 0 };
						},
					},
				),
			).rejects.toThrow(/symlink/i);

			expect(spawned).toBe(0);
		}
	});

	test("creates unpredictable 0o700 temp outDir when omitted and writes 0o600 scope.yaml atomically", async () => {
		const root = createTempDir("hermes-mkdtemp-");
		let capturedScopePath = "";

		const result = await runHermes(
			{
				target: "http://127.0.0.1:8787",
				projectDir: root,
				routes: [{ method: "GET", path: "/api/items" }],
				vulnHints: [],
			},
			{
				cwd: root,
				runProcess: async (_file, args) => {
					const scopeIdx = args.indexOf("--scope");
					const jsonIdx = args.indexOf("--out-json");
					const mdIdx = args.indexOf("--out-md");
					capturedScopePath = args[scopeIdx + 1]!;
					writeFileSync(
						args[jsonIdx + 1]!,
						JSON.stringify({ findings: 1, skipped_below_threshold: 2, app_type: "hono" }),
					);
					writeFileSync(args[mdIdx + 1]!, "# Report\n");
					return { stdout: "scan ok\n", stderr: "", code: 0 };
				},
			},
		);

		const createdDir = dirname(result.reportPath);
		tempDirs.push(createdDir);
		expect(createdDir).toContain("svelka-security-");
		expect(lstatSync(createdDir).mode & 0o777).toBe(0o700);
		expect(lstatSync(capturedScopePath).mode & 0o777).toBe(0o600);
		expect(readdirSync(createdDir).some((n) => n.startsWith(".scope-"))).toBe(false);
		expect(result.findings).toBe(1);
		expect(result.skipped).toBe(2);
		expect(result.appType).toBe("hono");
		expect(result.reportMd).toBe("# Report\n");
	});

	test("passes sanitized hints, clamped maxTurns, and controls HERMES_LIVE strictly", async () => {
		const root = createTempDir("hermes-args-");
		const outDir1 = join(root, "out1");
		const outDir2 = join(root, "out2");
		const prevLive = process.env.HERMES_LIVE;
		process.env.HERMES_LIVE = "1";

		try {
			let capturedArgs1: string[] = [];
			let capturedEnv1: NodeJS.ProcessEnv = {};
			await runHermes(
				{
					target: "https://example.test/api",
					projectDir: root,
					routes: [{ method: "GET", path: "/api/users" }],
					vulnHints: ["--evil", "xss", "XSS", "sqli", "a,b", "idor", "lfi"],
					maxTurns: 9999,
					live: false,
					outDir: outDir1,
				},
				{
					cwd: root,
					runProcess: async (_file, args, _cwd, env): Promise<HermesProcessResult> => {
						capturedArgs1 = args;
						capturedEnv1 = env;
						writeFileSync(join(outDir1, "report.json"), JSON.stringify({ findings: 0 }));
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			);

			expect(capturedArgs1).toContain("--llm-hint");
			expect(capturedArgs1[capturedArgs1.indexOf("--llm-hint") + 1]).toBe("xss,sqli,idor");
			expect(capturedArgs1[capturedArgs1.indexOf("--agent-budget") + 1]).toBe("100");
			expect(capturedArgs1).not.toContain("--live");
			expect(capturedEnv1.HERMES_LIVE).toBeUndefined();

			let capturedArgs2: string[] = [];
			let capturedEnv2: NodeJS.ProcessEnv = {};
			await runHermes(
				{
					target: "https://example.test/api",
					projectDir: root,
					routes: [],
					vulnHints: ["--flag-only", "bad hint"],
					live: true,
					outDir: outDir2,
				},
				{
					cwd: root,
					runProcess: async (_file, args, _cwd, env): Promise<HermesProcessResult> => {
						capturedArgs2 = args;
						capturedEnv2 = env;
						writeFileSync(join(outDir2, "report.json"), JSON.stringify({ findings: 0 }));
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			);

			expect(capturedArgs2).not.toContain("--llm");
			expect(capturedArgs2).not.toContain("--llm-hint");
			expect(capturedArgs2).not.toContain("--agent");
			expect(capturedArgs2).toContain("--live");
			expect(capturedEnv2.HERMES_LIVE).toBe("1");
		} finally {
			if (prevLive === undefined) delete process.env.HERMES_LIVE;
			else process.env.HERMES_LIVE = prevLive;
		}
	});

	test("refuses post-spawn symlinked report.json and report.md", async () => {
		const root = createTempDir("hermes-post-sym-");
		const outside = createTempDir("hermes-post-secret-");
		const secretJson = join(outside, "secret.json");
		const secretMd = join(outside, "secret.md");
		writeFileSync(secretJson, JSON.stringify({ findings: 7 }));
		writeFileSync(secretMd, "TOP_SECRET_CONTENT");

		const outDirJson = join(root, "out-json");
		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: outDirJson,
				},
				{
					cwd: root,
					runProcess: async () => {
						symlinkSync(secretJson, join(outDirJson, "report.json"));
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/symlink/i);

		const outDirMd = join(root, "out-md");
		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: outDirMd,
				},
				{
					cwd: root,
					runProcess: async () => {
						writeFileSync(join(outDirMd, "report.json"), JSON.stringify({ findings: 0 }));
						symlinkSync(secretMd, join(outDirMd, "report.md"));
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/symlink/i);
	});

	test("refuses oversized report.json and report.md exceeding MAX_REPORT_BYTES (4 MiB)", async () => {
		const root = createTempDir("hermes-oversize-report-");
		const bigPayload = "a".repeat(MAX_REPORT_BYTES + 64);

		const outDirJson = join(root, "out-big-json");
		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: outDirJson,
				},
				{
					cwd: root,
					runProcess: async () => {
						writeFileSync(join(outDirJson, "report.json"), `{"findings":1,"pad":"${bigPayload}"}`);
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/maximum allowed size/i);

		const outDirMd = join(root, "out-big-md");
		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: outDirMd,
				},
				{
					cwd: root,
					runProcess: async () => {
						writeFileSync(join(outDirMd, "report.json"), JSON.stringify({ findings: 0 }));
						writeFileSync(join(outDirMd, "report.md"), bigPayload);
						return { stdout: "", stderr: "", code: 0 };
					},
				},
			),
		).rejects.toThrow(/maximum allowed size/i);
	});

	test("rejects non-object JSON reports (array, null, primitives) and missing numeric findings", async () => {
		const root = createTempDir("hermes-bad-json-shape-");
		for (const [idx, body] of ["[]", "null", "42", '"hello"', '{"findings":"3"}'].entries()) {
			const outDir = join(root, `out-${idx}`);
			await expect(
				runHermes(
					{
						target: "http://127.0.0.1:8787",
						projectDir: root,
						routes: [],
						vulnHints: [],
						outDir,
					},
					{
						cwd: root,
						runProcess: async () => {
							writeFileSync(join(outDir, "report.json"), body);
							return { stdout: "", stderr: "", code: 0 };
						},
					},
				),
			).rejects.toThrow();
		}
	});

	test("sanitizes terminal control characters in rawOutput and failure error details", async () => {
		const root = createTempDir("hermes-ctrl-output-");
		const outDirOk = join(root, "ok");
		const ok = await runHermes(
			{
				target: "http://127.0.0.1:8787",
				projectDir: root,
				routes: [],
				vulnHints: [],
				outDir: outDirOk,
			},
			{
				cwd: root,
				runProcess: async () => {
					writeFileSync(join(outDirOk, "report.json"), JSON.stringify({ findings: 0 }));
					return { stdout: "line1\x1b[31m\x07\nline2\x00", stderr: "\x7ferr", code: 0 };
				},
			},
		);
		expect(ok.rawOutput).toBe("line1[31m\nline2err");

		const outDirFail = join(root, "fail");
		await expect(
			runHermes(
				{
					target: "http://127.0.0.1:8787",
					projectDir: root,
					routes: [],
					vulnHints: [],
					outDir: outDirFail,
				},
				{
					cwd: root,
					runProcess: async () => ({ stdout: "", stderr: "boom\x1b]0;pwn\x07", code: 2 }),
				},
			),
		).rejects.toThrow("Hermes scan failed: boom]0;pwn");
	});

	test("runProcess caps stdout and stderr accumulation cleanly without deadlocking", async () => {
		const root = createTempDir("hermes-bounded-io-");
		const cap = 4096;
		const res = await runProcess(
			process.execPath,
			[
				"-e",
				'const chunk = "A".repeat(4096); for (let i = 0; i < 64; i++) { process.stdout.write(chunk); process.stderr.write("B".repeat(4096)); }',
			],
			root,
			process.env,
			10_000,
			cap,
		);
		expect(res.code).toBe(0);
		expect(Buffer.byteLength(res.stdout, "utf8")).toBe(cap);
		expect(Buffer.byteLength(res.stderr, "utf8")).toBe(cap);
		expect(MAX_OUTPUT_BYTES).toBe(2 * 1024 * 1024);
	});

	test("runProcess kills entire detached process group (including grandchildren) on timeout", async () => {
		if (process.platform === "win32") return;
		const root = createTempDir("hermes-pg-timeout-");
		const pidFile = join(root, "pids.json");
		const childScript = `
			const { spawn } = require("node:child_process");
			const { writeFileSync } = require("node:fs");
			const grand = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
			writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
			process.on("SIGTERM", () => {});
			setInterval(() => {}, 1000);
		`;

		await expect(
			runProcess(process.execPath, ["-e", childScript], root, process.env, 500),
		).rejects.toThrow(/timed out/i);

		expect(existsSync(pidFile)).toBe(true);
		const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grand: number };
		trackedPids.push(pids.child, pids.grand);

		// Both ignored SIGTERM, so the 1500ms unref'd SIGKILL escalation must terminate the group
		expect(await waitForPidExit(pids.child, 3_500)).toBe(true);
		expect(await waitForPidExit(pids.grand, 3_500)).toBe(true);
	});
});

describe("extractor.ts — Symlink, Bounds & Route Extraction Hardening", () => {
	test("returns clean empty result for nonexistent, regular-file, or symlinked root dir", () => {
		const root = createTempDir("ext-bad-root-");
		const realProject = join(root, "real");
		mkdirSync(realProject);
		writeFileSync(join(realProject, "package.json"), JSON.stringify({ dependencies: { hono: "1" } }));
		writeFileSync(join(realProject, "index.ts"), 'app.get("/secret-route", () => {});');

		const symlinkRoot = join(root, "symlink-root");
		symlinkSync(realProject, symlinkRoot);
		const regularFile = join(root, "file.txt");
		writeFileSync(regularFile, "not a directory");

		for (const target of [join(root, "does-not-exist"), regularFile, symlinkRoot]) {
			const res = extractProject(target);
			expect(res).toEqual({
				framework: "unknown",
				routes: [],
				authPatterns: [],
				vulnHints: [],
				devPort: 3000,
			});
		}
	});

	test("detects cloudflare-worker, nextjs, fastify, express, hono, and unknown frameworks", () => {
		const cases: Array<{ pkg: Record<string, unknown> | null; framework: string; devPort: number }> =
			[
				{ pkg: { devDependencies: { wrangler: "^3" } }, framework: "cloudflare-worker", devPort: 8787 },
				{ pkg: { scripts: { dev: "wrangler dev" } }, framework: "cloudflare-worker", devPort: 8787 },
				{ pkg: { dependencies: { next: "^15" } }, framework: "nextjs", devPort: 3000 },
				{ pkg: { dependencies: { fastify: "^5" } }, framework: "fastify", devPort: 3000 },
				{ pkg: { dependencies: { express: "^4" } }, framework: "express", devPort: 3000 },
				{ pkg: { dependencies: { hono: "^4" } }, framework: "hono", devPort: 8787 },
				{ pkg: { name: "plain" }, framework: "unknown", devPort: 3000 },
				{ pkg: null, framework: "unknown", devPort: 3000 },
			];

		for (const c of cases) {
			const dir = createTempDir("ext-fw-");
			if (c.pkg !== null) {
				writeFileSync(join(dir, "package.json"), JSON.stringify(c.pkg));
			}
			const res = extractProject(dir);
			expect(res.framework).toBe(c.framework);
			expect(res.devPort).toBe(c.devPort);
		}
	});

	test("ignores symlinked package.json without leaking outside target", () => {
		const project = createTempDir("ext-sym-pkg-");
		const outside = createTempDir("ext-sym-pkg-out-");
		const externalPkg = join(outside, "package.json");
		writeFileSync(externalPkg, JSON.stringify({ devDependencies: { wrangler: "^3" } }));
		symlinkSync(externalPkg, join(project, "package.json"));

		const res = extractProject(project);
		expect(res.framework).toBe("unknown");
		expect(res.devPort).toBe(3000);
	});

	test("ignores oversized package.json (> MAX_FILE_BYTES) safely", () => {
		const project = createTempDir("ext-big-pkg-");
		const oversized = `${JSON.stringify({ dependencies: { express: "^4" } })}${" ".repeat(MAX_FILE_BYTES + 100)}`;
		writeFileSync(join(project, "package.json"), oversized);

		const res = extractProject(project);
		expect(res.framework).toBe("unknown");
		expect(res.devPort).toBe(3000);
	});

	test("readFileSafe refuses symlinks, directories, and oversized files while reading regular files", () => {
		const dir = createTempDir("ext-readsafe-");
		const regular = join(dir, "ok.ts");
		writeFileSync(regular, "export const x = 1;");
		const link = join(dir, "link.ts");
		symlinkSync(regular, link);
		const big = join(dir, "big.ts");
		writeFileSync(big, "x".repeat(MAX_FILE_BYTES + 1));

		expect(readFileSafe(regular)).toBe("export const x = 1;");
		expect(readFileSafe(link)).toBe("");
		expect(readFileSafe(dir)).toBe("");
		expect(readFileSafe(big)).toBe("");
		expect(readFileSafe(join(dir, "missing.ts"))).toBe("");
	});

	test("walk() does NOT traverse symlinked subdirectories pointing outside project root", () => {
		const project = createTempDir("ext-escape-dir-");
		const outside = createTempDir("ext-escape-outside-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { express: "^4" } }));
		mkdirSync(join(project, "src"));
		writeFileSync(join(project, "src", "app.ts"), 'app.get("/internal-ok", h);');

		writeFileSync(
			join(outside, "leaked.ts"),
			'app.get("/leaked-from-outside", h);\nimport jwt from "jsonwebtoken";\njwt.sign({}, "s");',
		);
		symlinkSync(outside, join(project, "src", "etc"));

		const res = extractProject(project);
		expect(res.routes.map((r) => r.path)).toEqual(["/internal-ok"]);
		expect(res.authPatterns).not.toContain("jwt");
	});

	test("walk() does NOT read symlinked source files pointing to outside secrets", () => {
		const project = createTempDir("ext-escape-file-");
		const outside = createTempDir("ext-escape-secret-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { hono: "^4" } }));
		writeFileSync(join(project, "index.ts"), 'app.get("/safe", h);');

		const outsideFile = join(outside, "secret.ts");
		writeFileSync(
			outsideFile,
			'app.post("/secret-route", h);\nconst p = prisma.user.findMany();',
		);
		symlinkSync(outsideFile, join(project, "linked.ts"));

		const res = extractProject(project);
		expect(res.routes.map((r) => r.path)).toEqual(["/safe"]);
		expect(res.authPatterns).not.toContain("database");
	});

	test("walk() terminates immediately on parent and mutual symlink cycles", () => {
		const project = createTempDir("ext-sym-cycle-");
		mkdirSync(join(project, "src", "a"), { recursive: true });
		mkdirSync(join(project, "src", "b"), { recursive: true });
		writeFileSync(join(project, "src", "ok.ts"), 'app.get("/alive", h);');
		symlinkSync("..", join(project, "src", "loop"));
		symlinkSync(join(project, "src", "b"), join(project, "src", "a", "to-b"));
		symlinkSync(join(project, "src", "a"), join(project, "src", "b", "to-a"));

		const start = Date.now();
		const res = extractProject(project);
		expect(Date.now() - start).toBeLessThan(2_000);
		expect(res.routes.map((r) => r.path)).toEqual(["/alive"]);
	});

	test("extracts Hono and Cloudflare Worker routes with deduplication", () => {
		const project = createTempDir("ext-cf-hono-");
		writeFileSync(
			join(project, "package.json"),
			JSON.stringify({ devDependencies: { wrangler: "^3" } }),
		);
		writeFileSync(
			join(project, "worker.ts"),
			[
				'app.get("/health", h);',
				'app.post("/submit", h);',
				'app.all("/any", h);',
				'if (path === "/v1/status") return ok();',
				'if (path === "/v1/status") return dup();',
				'if (path.startsWith("/v1/files/")) return serve();',
			].join("\n"),
		);

		const res = extractProject(project);
		expect(res.framework).toBe("cloudflare-worker");
		expect(res.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /health",
			"POST /submit",
			"ALL /any",
			"GET /v1/status",
			"GET /v1/files/*",
		]);
		expect(res.vulnHints).toContain("ssrf");
		expect(res.vulnHints).toContain("lfi");
	});

	test("extracts Express routes across files and deduplicates by method+path", () => {
		const project = createTempDir("ext-express-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { express: "^4" } }));
		writeFileSync(
			join(project, "a.ts"),
			'app.get("/users", h); router.post("/users", h); router.delete("/users/:id", h);',
		);
		writeFileSync(join(project, "b.ts"), 'app.get("/users", h2);');

		const res = extractProject(project);
		expect(res.framework).toBe("express");
		expect(res.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /users",
			"POST /users",
			"DELETE /users/:id",
		]);
	});

	test("extracts Next.js routes from pages/api and app/api while ignoring non-API routes", () => {
		const project = createTempDir("ext-nextjs-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { next: "^15" } }));
		mkdirSync(join(project, "pages", "api"), { recursive: true });
		mkdirSync(join(project, "app", "api", "upload"), { recursive: true });
		mkdirSync(join(project, "src", "app", "api", "health"), { recursive: true });
		mkdirSync(join(project, "components"), { recursive: true });

		writeFileSync(
			join(project, "pages", "api", "items.ts"),
			"export async function GET() {}\nexport function POST() {}",
		);
		writeFileSync(
			join(project, "app", "api", "upload", "route.ts"),
			"export async function PUT() {}",
		);
		writeFileSync(
			join(project, "src", "app", "api", "health", "route.ts"),
			"export function GET() {}",
		);
		writeFileSync(
			join(project, "components", "widget.ts"),
			"export function GET() {}",
		);

		const res = extractProject(project);
		expect(res.framework).toBe("nextjs");
		const extracted = res.routes.map((r) => `${r.method} ${r.path}`).sort();
		expect(extracted).toEqual([
			"GET /api/health",
			"GET /api/items",
			"POST /api/items",
			"PUT /api/upload",
		]);
		expect(res.vulnHints).toContain("lfi");
	});

	test("rejects multiline and control-character route payloads from untrusted source files", () => {
		const project = createTempDir("ext-ctrl-routes-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { hono: "^4" } }));
		writeFileSync(
			join(project, "evil.ts"),
			[
				'app.get("/clean", h);',
				'app.get(`/api"\n    path_deny: []\n    x: "`, h);',
				'app.post(`/crlf\r\ninject`, h);',
				'app.put(`/nul\x00inject`, h);',
				'app.delete(`/esc\x1binject`, h);',
				'app.patch(`/del\x7finject`, h);',
			].join("\n"),
		);

		const res = extractProject(project);
		expect(res.routes.map((r) => r.path)).toEqual(["/clean"]);
	});

	test("caps extracted uniqueRoutes to MAX_ROUTES (500)", () => {
		const project = createTempDir("ext-cap-routes-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { express: "^4" } }));
		const lines = Array.from({ length: 650 }, (_, i) => `app.get("/r/${i}", h);`);
		writeFileSync(join(project, "routes.ts"), lines.join("\n"));

		const res = extractProject(project);
		expect(EXTRACTOR_MAX_ROUTES).toBe(500);
		expect(res.routes).toHaveLength(500);
		expect(res.routes[0]!.path).toBe("/r/0");
		expect(res.routes[499]!.path).toBe("/r/499");
	});

	test("derives auth patterns and vuln hints accurately and skips vendor/cache directories", () => {
		const project = createTempDir("ext-auth-hints-");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { express: "^4" } }));
		writeFileSync(
			join(project, "auth.ts"),
			[
				'import jwt from "jsonwebtoken";',
				"req.session.user = 1;",
				'const h = "Authorization: Bearer token";',
				"verifyToken(h);",
				"bcrypt.hash(pw, 10);",
				"app.use(cors());",
				"app.use(csrfProtection);",
				"const rows = drizzle(db);",
				'app.post("/upload-file", handler);',
			].join("\n"),
		);
		mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(project, "node_modules", "pkg", "index.ts"), 'app.get("/nm-route", h);');
		mkdirSync(join(project, ".venv", "lib"), { recursive: true });
		writeFileSync(join(project, ".venv", "lib", "x.ts"), 'app.get("/venv-route", h);');

		const res = extractProject(project);
		expect(res.routes.map((r) => r.path)).toEqual(["/upload-file"]);
		expect(res.authPatterns.sort()).toEqual([
			"bearer-token",
			"cors",
			"csrf",
			"database",
			"jwt",
			"password-hash",
			"session-cookie",
			"token-verify",
		]);
		expect(res.vulnHints.sort()).toEqual([
			"cors-misconfiguration",
			"csrf",
			"idor",
			"jwt-none-alg",
			"lfi",
			"nosqli",
			"session-fixation",
			"sqli",
			"ssrf",
			"xss",
		]);
	});
});
