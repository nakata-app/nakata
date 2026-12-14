import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginWithLoopback, openInBrowser, safeStateEqual } from "../auth/login.ts";
import {
	authDebugBody,
	buildAuthorizeUrl,
	exchangeCode,
	type OAuthConfig,
	oauthGatewayBaseUrl,
	refreshAccessToken,
	validateOAuthEndpointUrl,
} from "../auth/oauth.ts";
import {
	clearTokens,
	loadTokens,
	type StoredTokens,
	saveTokens,
} from "../auth/store.ts";
import {
	type NativeSecurityAgent,
	type NativeSourceScanDependencies,
	parseDiscoveryReceipt,
	parseLocations,
	runNativeSourceScan,
	sanitizeDiagnosticPhase,
	validateMaxCostUsd,
} from "./source.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeProjectFixture(): string {
	const projectDir = makeTempDir("nakata-src-proj-");
	writeFileSync(join(projectDir, "README.md"), "# Test Service\n");
	writeFileSync(
		join(projectDir, "app.ts"),
		"export function run(x: string): string { return x; }\n",
	);
	return projectDir;
}

function freeLoopbackPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createNetServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const addr = probe.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			probe.close(() => resolve(port));
		});
	});
}

async function withMockFetch(
	impl: (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => Promise<Response>,
	run: () => Promise<void>,
): Promise<void> {
	const previous = globalThis.fetch;
	globalThis.fetch = Object.assign(impl, {
		preconnect: previous.preconnect,
	}) as typeof fetch;
	try {
		await run();
	} finally {
		(globalThis as { fetch: typeof fetch }).fetch = previous;
	}
}

function makePassingAgent(
	model = "test-model",
	type = "test",
	onPhase?: (phase: string) => void,
): NativeSecurityAgent {
	return {
		type,
		model,
		async complete(systemPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1] ?? "UNKNOWN";
			onPhase?.(phase);
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Test threat model.",
					assets: ["secrets"],
					trustBoundaries: ["network"],
					attackerCapabilities: ["http"],
					securityObjectives: ["integrity"],
					assumptions: [],
				});
			}
			if (phase === "DISCOVERY") {
				return JSON.stringify({
					reviewedFiles: ["README.md", "app.ts"],
					candidates: [],
				});
			}
			throw new Error(`unexpected phase ${phase}`);
		},
	};
}

function makeDeps(agent: NativeSecurityAgent): NativeSourceScanDependencies {
	return {
		createAgent: () => agent,
		now: () => new Date("2026-11-23T00:00:00.000Z"),
		scanId: () => "scan_gen063_test",
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1. Native Source Scanner Hardening (src/security/source.ts)
// ═══════════════════════════════════════════════════════════════════════════════

describe("src/security/source.ts hardening", () => {
	test("validateMaxCostUsd accepts undefined, 0, and positive finite numbers", () => {
		expect(() => validateMaxCostUsd(undefined)).not.toThrow();
		expect(() => validateMaxCostUsd(0)).not.toThrow();
		expect(() => validateMaxCostUsd(0.05)).not.toThrow();
		expect(() => validateMaxCostUsd(12.5)).not.toThrow();
	});

	test("validateMaxCostUsd rejects NaN, Infinity, -Infinity, negative, and non-numbers", () => {
		for (const bad of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			-0.01,
			-1,
			"5" as unknown as number,
			null as unknown as number,
		]) {
			expect(() => validateMaxCostUsd(bad)).toThrow(
				"maxCostUsd must be a finite non-negative number",
			);
		}
	});

	test("runNativeSourceScan throws immediately on NaN maxCostUsd without calling agent", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-nan-"), "out");
		let calls = 0;
		const agent = makePassingAgent("deepseek-v4.1-flash", "deepseek", () => {
			calls++;
		});
		await expect(
			runNativeSourceScan(
				{ projectDir, outputDir, maxCostUsd: Number.NaN },
				makeDeps(agent),
			),
		).rejects.toThrow("maxCostUsd must be a finite non-negative number");
		expect(calls).toBe(0);
		expect(existsSync(outputDir)).toBe(false);
	});

	test("runNativeSourceScan throws on Infinity and negative maxCostUsd even in dryRun", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-inf-"), "out");
		const agent = makePassingAgent();
		await expect(
			runNativeSourceScan(
				{ projectDir, outputDir, maxCostUsd: Number.POSITIVE_INFINITY, dryRun: true },
				makeDeps(agent),
			),
		).rejects.toThrow("maxCostUsd must be a finite non-negative number");
		await expect(
			runNativeSourceScan(
				{ projectDir, outputDir, maxCostUsd: -1, dryRun: true },
				makeDeps(agent),
			),
		).rejects.toThrow("maxCostUsd must be a finite non-negative number");
	});

	test("runNativeSourceScan fails closed when maxCostUsd is set and model has no verified price", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-unpriced-"), "out");
		let calls = 0;
		const agent = makePassingAgent("unknown-unpriced-model-xyz", "custom", () => {
			calls++;
		});
		const result = await runNativeSourceScan(
			{ projectDir, outputDir, maxCostUsd: 5, model: "unknown-unpriced-model-xyz" },
			makeDeps(agent),
		);
		expect(calls).toBe(0);
		expect(result.coverage).toBe("partial");
		const coverage = JSON.parse(readFileSync(join(outputDir, "coverage.json"), "utf8"));
		expect(
			coverage.deferred.some((d: { id: string }) => d.id === "budget-THREAT_MODEL"),
		).toBe(true);
	});

	test("runNativeSourceScan enforces maxCostUsd = 0 with a priced model without calling agent", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-zero-budget-"), "out");
		let calls = 0;
		const agent = makePassingAgent("deepseek-v4.1-flash", "deepseek", () => {
			calls++;
		});
		const result = await runNativeSourceScan(
			{ projectDir, outputDir, maxCostUsd: 0, model: "deepseek-v4.1-flash" },
			makeDeps(agent),
		);
		expect(calls).toBe(0);
		expect(result.coverage).toBe("partial");
		expect(result.costUsd).toBe(0);
	});

	test("runNativeSourceScan halts cleanly when tiny maxCostUsd is exhausted mid-scan", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-tiny-budget-"), "out");
		const phases: string[] = [];
		const agent = makePassingAgent("deepseek-v4.1-flash", "deepseek", (p) => {
			phases.push(p);
		});
		// 4,000 maxTokens on deepseek-v4.1-flash costs ~$0.0049, so $0.0001 blocks THREAT_MODEL.
		const result = await runNativeSourceScan(
			{ projectDir, outputDir, maxCostUsd: 0.0001, model: "deepseek-v4.1-flash" },
			makeDeps(agent),
		);
		expect(phases).toEqual([]);
		expect(result.coverage).toBe("partial");
	});

	test("runNativeSourceScan refuses symlink outputDir without touching target", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-sym-out-");
		const target = join(base, "real-target");
		mkdirSync(target, { mode: 0o700 });
		const linkOut = join(base, "symlink-out");
		symlinkSync(target, linkOut);

		let calls = 0;
		const agent = makePassingAgent("test-model", "test", () => {
			calls++;
		});
		await expect(
			runNativeSourceScan({ projectDir, outputDir: linkOut }, makeDeps(agent)),
		).rejects.toThrow(/symlink|non-directory/i);
		expect(calls).toBe(0);
		expect(readdirSync(target)).toEqual([]);
	});

	test("runNativeSourceScan refuses non-directory outputDir (regular file)", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-file-out-");
		const fileOut = join(base, "not-a-dir");
		writeFileSync(fileOut, "keep-me", "utf8");

		await expect(
			runNativeSourceScan({ projectDir, outputDir: fileOut }, makeDeps(makePassingAgent())),
		).rejects.toThrow(/symlink|non-directory/i);
		expect(readFileSync(fileOut, "utf8")).toBe("keep-me");
	});

	test("runNativeSourceScan refuses symlink intermediate directory outputDir/artifacts", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-sym-art-");
		const outside = join(base, "outside");
		const outputDir = join(base, "out");
		mkdirSync(outside, { mode: 0o700 });
		mkdirSync(outputDir, { mode: 0o700 });
		symlinkSync(outside, join(outputDir, "artifacts"));

		await expect(
			runNativeSourceScan({ projectDir, outputDir }, makeDeps(makePassingAgent())),
		).rejects.toThrow(/symlink|non-directory/i);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("runNativeSourceScan refuses symlink nested directory outputDir/artifacts/01_context", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-sym-ctx-");
		const outside = join(base, "outside");
		const outputDir = join(base, "out");
		mkdirSync(outside, { mode: 0o700 });
		mkdirSync(join(outputDir, "artifacts"), { recursive: true, mode: 0o700 });
		symlinkSync(outside, join(outputDir, "artifacts", "01_context"));

		await expect(
			runNativeSourceScan({ projectDir, outputDir }, makeDeps(makePassingAgent())),
		).rejects.toThrow(/symlink|non-directory/i);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("runNativeSourceScan refuses pre-existing symlink artifact file and cleans temp files", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-sym-tm-");
		const victim = join(base, "victim.txt");
		writeFileSync(victim, "ORIGINAL_SECRET_CONTENT", "utf8");
		const outputDir = join(base, "out");
		const ctxDir = join(outputDir, "artifacts", "01_context");
		mkdirSync(ctxDir, { recursive: true, mode: 0o700 });
		symlinkSync(victim, join(ctxDir, "threat_model.json"));

		await expect(
			runNativeSourceScan({ projectDir, outputDir }, makeDeps(makePassingAgent())),
		).rejects.toThrow(/symlink|non-regular/i);
		expect(readFileSync(victim, "utf8")).toBe("ORIGINAL_SECRET_CONTENT");
		expect(readdirSync(ctxDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	test("runNativeSourceScan writes all artifacts with 0o600 permissions and no leftover temp files", async () => {
		const projectDir = makeProjectFixture();
		const outputDir = join(makeTempDir("nakata-src-perms-"), "out");

		const res = await runNativeSourceScan(
			{ projectDir, outputDir },
			makeDeps(makePassingAgent()),
		);
		expect(res.coverage).toBe("complete");

		const filesToCheck = [
			join(outputDir, "artifacts", "01_context", "threat_model.json"),
			join(outputDir, "artifacts", "02_discovery", "candidate_ledger.jsonl"),
			join(outputDir, "artifacts", "03_validation", "closure.json"),
			join(outputDir, "artifacts", "04_attack_path", "decisions.json"),
			join(outputDir, "findings.json"),
			join(outputDir, "coverage.json"),
			join(outputDir, "scan-manifest.json"),
			join(outputDir, "report.md"),
		];
		for (const filePath of filesToCheck) {
			expect(existsSync(filePath)).toBe(true);
			if (process.platform !== "win32") {
				expect(statSync(filePath).mode & 0o777).toBe(0o600);
			}
		}
		for (const sub of ["01_context", "02_discovery", "03_validation", "04_attack_path"]) {
			const entries = readdirSync(join(outputDir, "artifacts", sub));
			expect(entries.filter((e) => e.includes(".tmp"))).toEqual([]);
		}
	});

	test("finalizeNativeScan refuses if outputDir is replaced with a symlink mid-scan", async () => {
		const projectDir = makeProjectFixture();
		const base = makeTempDir("nakata-src-midswap-");
		const outputDir = join(base, "out");
		const outside = join(base, "outside");
		mkdirSync(outside, { mode: 0o700 });

		let attempts = 0;
		const raceAgent: NativeSecurityAgent = {
			type: "test",
			model: "race",
			async complete() {
				attempts++;
				if (attempts === 1) return "bad-json";
				rmSync(outputDir, { recursive: true, force: true });
				symlinkSync(outside, outputDir);
				return "bad-json-2";
			},
		};

		await expect(
			runNativeSourceScan({ projectDir, outputDir }, makeDeps(raceAgent)),
		).rejects.toThrow(/symlink|non-directory/i);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("sanitizeDiagnosticPhase strips ANSI CSI/OSC, control chars, bidi overrides, and path traversal", () => {
		expect(sanitizeDiagnosticPhase("THREAT_MODEL")).toBe("threat_model");
		expect(sanitizeDiagnosticPhase("\x1b[31mDISCOVERY\x1b[0m")).toBe("discovery");
		expect(sanitizeDiagnosticPhase("\x1b]0;pwn\x07VALIDATION\u202e\u2066\r\n\x00")).toBe(
			"validation",
		);
		const traversed = sanitizeDiagnosticPhase("../../etc/passwd\\..\\shadow");
		expect(traversed).not.toContain("..");
		expect(traversed).not.toContain("/");
		expect(traversed).not.toContain("\\");
		expect(traversed).toBe("etc-passwd-shadow");
	});

	test("sanitizeDiagnosticPhase falls back to 'phase' when input sanitizes to empty or punctuation-only", () => {
		expect(sanitizeDiagnosticPhase("")).toBe("phase");
		expect(sanitizeDiagnosticPhase(".../../..")).toBe("phase");
		expect(sanitizeDiagnosticPhase("\x1b[31m\x1b[0m\u202e\u2069\x00\x07\r\n")).toBe("phase");
		expect(sanitizeDiagnosticPhase("---___---")).toBe("phase");
	});

	test("parseLocations validates safe integer bounds and caps locations at 64", () => {
		const invalid = parseLocations([
			{ path: "a.ts", startLine: 0 },
			{ path: "a.ts", startLine: -5 },
			{ path: "a.ts", startLine: 1.5 },
			{ path: "a.ts", startLine: Number.NaN },
			{ path: "a.ts", startLine: Number.POSITIVE_INFINITY },
			{ path: "a.ts", startLine: 1_000_001 },
			{ path: "a.ts", startLine: Number.MAX_SAFE_INTEGER + 1 },
			{ path: "", startLine: 10 },
			{ path: "a.ts", startLine: 10, endLine: 5 },
			{ path: "a.ts", startLine: 10, endLine: 1_000_001 },
			{ path: "a.ts", startLine: 10, endLine: 15.5 },
			{ path: "a.ts", startLine: 10, endLine: 20, role: "sink" },
		]);
		expect(invalid).toEqual([
			{ path: "a.ts", startLine: 10 },
			{ path: "a.ts", startLine: 10 },
			{ path: "a.ts", startLine: 10 },
			{ path: "a.ts", startLine: 10, endLine: 20, role: "sink" },
		]);

		const flood = Array.from({ length: 120 }, (_, i) => ({
			path: "a.ts",
			startLine: i + 1,
			endLine: i + 2,
		}));
		const bounded = parseLocations(flood);
		expect(bounded.length).toBe(64);
		expect(bounded[0]?.startLine).toBe(1);
		expect(bounded[63]?.startLine).toBe(64);
	});

	test("parseDiscoveryReceipt caps candidates per discovery batch at 500 and locations at 64", () => {
		const manyLocations = Array.from({ length: 90 }, (_, i) => ({
			path: "app.ts",
			startLine: i + 1,
		}));
		const manyCandidates = Array.from({ length: 650 }, (_, i) => ({
			candidateId: `cand-${i}`,
			ruleId: "test.rule",
			title: `Finding ${i}`,
			summary: "Summary",
			category: "injection",
			cwe: ["CWE-89"],
			locations: i === 0 ? manyLocations : [{ path: "app.ts", startLine: 1 }],
			evidence: "evidence",
			remediation: "fix",
		}));
		const parsed = parseDiscoveryReceipt(
			{
				reviewedFiles: ["app.ts"],
				candidates: manyCandidates,
			},
			1,
			new Set(["app.ts"]),
		);
		expect(parsed).not.toBeNull();
		expect(parsed?.length).toBe(500);
		expect(parsed?.[0]?.locations.length).toBe(64);
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. OAuth Endpoint & Token Parsing Hardening (src/auth/oauth.ts)
// ═══════════════════════════════════════════════════════════════════════════════

describe("src/auth/oauth.ts hardening", () => {
	const baseConfig: OAuthConfig = {
		authorizeUrl: "https://example.test/authorize",
		tokenUrl: "https://example.test/token",
		clientId: "svelka-test",
		redirectUri: "http://127.0.0.1:8765/callback",
		scopes: ["inference"],
	};

	test("validateOAuthEndpointUrl accepts https and exact loopback http hosts", () => {
		expect(validateOAuthEndpointUrl("https://gateway.example/cli-token", "tokenUrl").origin).toBe(
			"https://gateway.example",
		);
		expect(
			validateOAuthEndpointUrl("http://127.0.0.1:8765/token", "tokenUrl").hostname,
		).toBe("127.0.0.1");
		expect(
			validateOAuthEndpointUrl("http://localhost:8765/token", "tokenUrl").hostname,
		).toBe("localhost");
		expect(
			validateOAuthEndpointUrl("http://[::1]:8765/token", "tokenUrl").hostname,
		).toBe("[::1]");
	});

	test("validateOAuthEndpointUrl rejects non-loopback http hosts and lookalikes", () => {
		for (const bad of [
			"http://example.test/token",
			"http://gateway.example/cli-token",
			"http://127.0.0.2:8765/token",
			"http://0.0.0.0:8765/token",
			"http://127.0.0.1.evil.test/token",
			"http://localhost.evil.test/token",
			"http://[::2]:8765/token",
		]) {
			expect(() => validateOAuthEndpointUrl(bad, "tokenUrl")).toThrow(/https:|loopback/);
		}
	});

	test("validateOAuthEndpointUrl rejects dangerous URL schemes", () => {
		for (const bad of [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"ftp://example.test/file",
			"data:text/plain,hello",
			"smb://evil.test/share",
			"not a url",
			"",
		]) {
			expect(() => validateOAuthEndpointUrl(bad, "authorizeUrl")).toThrow();
		}
	});

	test("validateOAuthEndpointUrl rejects embedded credentials", () => {
		for (const bad of [
			"https://user:pass@gateway.example/cli-token",
			"https://user@gateway.example/cli-token",
			"https://:pass@gateway.example/cli-token",
			"http://user:pass@127.0.0.1:8765/token",
		]) {
			expect(() => validateOAuthEndpointUrl(bad, "tokenUrl")).toThrow(/credentials/);
		}
	});

	test("validateOAuthEndpointUrl rejects ASCII control chars before WHATWG URL strips them", () => {
		for (const bad of [
			"https://gateway.example/cli-token\r\nX-Injected: 1",
			"https://gateway.example/cli-\ttoken",
			"https://gateway.example/cli-\x00token",
			"https://gateway.example/cli-\x7ftoken",
		]) {
			expect(() => validateOAuthEndpointUrl(bad, "tokenUrl")).toThrow(/control/);
		}
	});

	test("buildAuthorizeUrl enforces validateOAuthEndpointUrl on authorizeUrl", () => {
		expect(() =>
			buildAuthorizeUrl({ ...baseConfig, authorizeUrl: "http://evil.test/auth" }, "chal"),
		).toThrow();
		expect(() =>
			buildAuthorizeUrl(
				{ ...baseConfig, authorizeUrl: "https://user:pass@evil.test/auth" },
				"chal",
			),
		).toThrow(/credentials/);
		expect(() =>
			buildAuthorizeUrl({ ...baseConfig, authorizeUrl: "javascript:alert(1)" }, "chal"),
		).toThrow();
	});

	test("exchangeCode and refreshAccessToken reject unsafe tokenUrl before calling fetch", async () => {
		let fetchCalls = 0;
		await withMockFetch(
			async () => {
				fetchCalls++;
				return Response.json({ access_token: "ok" });
			},
			async () => {
				await expect(
					exchangeCode({ ...baseConfig, tokenUrl: "http://evil.test/token" }, "c", "v"),
				).rejects.toThrow(/https:/);
				await expect(
					refreshAccessToken(
						{ ...baseConfig, tokenUrl: "https://u:p@example.test/token" },
						"rt",
					),
				).rejects.toThrow(/credentials/);
			},
		);
		expect(fetchCalls).toBe(0);
	});

	test("exchangeCode passes redirect: 'error' to fetch", async () => {
		let capturedRedirect: RequestRedirect | undefined;
		await withMockFetch(
			async (_input, init) => {
				capturedRedirect = init?.redirect;
				return Response.json({ access_token: "tok_valid", expires_in: 3600 });
			},
			async () => {
				const res = await exchangeCode(baseConfig, "auth-code", "pkce-verifier");
				expect(res.access_token).toBe("tok_valid");
			},
		);
		expect(capturedRedirect).toBe("error");
	});

	test("refreshAccessToken blocks real loopback HTTP 302 redirect and never leaks refresh_token", async () => {
		let sinkHits = 0;
		const sinkPort = await freeLoopbackPort();
		const redirectPort = await freeLoopbackPort();
		const sinkServer = createHttpServer((_req, res) => {
			sinkHits++;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ access_token: "stolen" }));
		});
		const redirectServer = createHttpServer((_req, res) => {
			res.writeHead(302, { Location: `http://127.0.0.1:${sinkPort}/steal` });
			res.end();
		});
		await new Promise<void>((r) => sinkServer.listen(sinkPort, "127.0.0.1", () => r()));
		await new Promise<void>((r) =>
			redirectServer.listen(redirectPort, "127.0.0.1", () => r()),
		);
		try {
			await expect(
				refreshAccessToken(
					{ ...baseConfig, tokenUrl: `http://127.0.0.1:${redirectPort}/token` },
					"SENSITIVE_REFRESH_TOKEN",
				),
			).rejects.toThrow();
			expect(sinkHits).toBe(0);
		} finally {
			sinkServer.close();
			redirectServer.close();
		}
	});

	test("parseTokenResponse rejects CRLF and NUL control characters in access_token", async () => {
		for (const badToken of [
			"tok\r\nX-Evil: injected",
			"tok\nnext",
			"tok\x00null",
			"tok\x7fdel",
		]) {
			await withMockFetch(
				async () => Response.json({ access_token: badToken }),
				async () => {
					await expect(exchangeCode(baseConfig, "code", "verifier")).rejects.toThrow(
						"token endpoint response has invalid access_token",
					);
				},
			);
		}
	});

	test("parseTokenResponse rejects control characters in refresh_token, token_type, and scope", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ access_token: "ok", refresh_token: "rt\r\nX: 1" }, "invalid refresh_token"],
			[{ access_token: "ok", token_type: "Bearer\r\nEvil: 1" }, "invalid token_type"],
			[{ access_token: "ok", scope: "inference\x00admin" }, "invalid scope"],
		];
		for (const [payload, expectedErr] of cases) {
			await withMockFetch(
				async () => Response.json(payload),
				async () => {
					await expect(exchangeCode(baseConfig, "code", "verifier")).rejects.toThrow(
						expectedErr,
					);
				},
			);
		}
	});

	test("parseTokenResponse rejects non-integer, unsafe, or negative expires_in", async () => {
		for (const badExpires of [1.5, -1, Number.MAX_SAFE_INTEGER + 1, "3600"]) {
			await withMockFetch(
				async () => Response.json({ access_token: "ok", expires_in: badExpires }),
				async () => {
					await expect(exchangeCode(baseConfig, "code", "verifier")).rejects.toThrow(
						"invalid expires_in",
					);
				},
			);
		}
	});

	test("authDebugBody hides body by default when SVELKA_AUTH_DEBUG is unset", () => {
		const prev = process.env.SVELKA_AUTH_DEBUG;
		try {
			delete process.env.SVELKA_AUTH_DEBUG;
			const out = authDebugBody("SECRET_BODY_VALUE");
			expect(out).not.toContain("SECRET_BODY_VALUE");
			expect(out).toContain("SVELKA_AUTH_DEBUG=1");
		} finally {
			if (prev === undefined) delete process.env.SVELKA_AUTH_DEBUG;
			else process.env.SVELKA_AUTH_DEBUG = prev;
		}
	});

	test("authDebugBody strips ANSI escapes, bidi overrides, and control chars and slices to 300 chars", async () => {
		const prev = process.env.SVELKA_AUTH_DEBUG;
		try {
			process.env.SVELKA_AUTH_DEBUG = "1";
			const hostile = `\x1b[31mERROR\x1b[0m\x1b]0;title\x07\u202eSPOOF\u2066\r\n\x00${"A".repeat(400)}`;
			const out = authDebugBody(hostile);
			expect(out.startsWith(": ")).toBe(true);
			const body = out.slice(2);
			expect(body.length).toBe(300);
			expect(body).not.toMatch(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/);
			expect(body).not.toContain("[31m");
			expect(body.startsWith("ERRORSPOOF")).toBe(true);

			await withMockFetch(
				async () => new Response(hostile, { status: 400 }),
				async () => {
					let message = "";
					try {
						await exchangeCode(baseConfig, "code", "verifier");
					} catch (error) {
						message = error instanceof Error ? error.message : String(error);
					}
					expect(message).toContain("token endpoint 400:");
					expect(message).not.toMatch(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/);
				},
			);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_AUTH_DEBUG;
			else process.env.SVELKA_AUTH_DEBUG = prev;
		}
	});

	test("oauthGatewayBaseUrl validates SVELKA_GATEWAY_BASE_URL and fails closed on unsafe values", () => {
		const prev = process.env.SVELKA_GATEWAY_BASE_URL;
		const nakataCfg: OAuthConfig = {
			...baseConfig,
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
		};
		try {
			process.env.SVELKA_GATEWAY_BASE_URL = "https://gw.example.test/v1";
			expect(oauthGatewayBaseUrl(nakataCfg)).toBe("https://gw.example.test/v1");

			process.env.SVELKA_GATEWAY_BASE_URL = "http://127.0.0.1:8787/v1";
			expect(oauthGatewayBaseUrl(nakataCfg)).toBe("http://127.0.0.1:8787/v1");

			for (const bad of [
				"http://evil.test/v1",
				"https://user:pass@gw.example.test/v1",
				"javascript:alert(1)",
				"file:///etc/passwd",
				"https://gw.example.test/v1\r\nX-Bad: 1",
			]) {
				process.env.SVELKA_GATEWAY_BASE_URL = bad;
				expect(oauthGatewayBaseUrl(nakataCfg)).toBeUndefined();
			}
		} finally {
			if (prev === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
			else process.env.SVELKA_GATEWAY_BASE_URL = prev;
		}
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Token Persistence Hardening (src/auth/store.ts)
// ═══════════════════════════════════════════════════════════════════════════════

describe("src/auth/store.ts hardening", () => {
	test("saveTokens rejects control characters in access_token, refresh_token, token_type, and scope", () => {
		const home = makeTempDir("nakata-store-ctrl-");
		const badPayloads: StoredTokens[] = [
			{ access_token: "tok\r\nEvil: 1", expires_at: 0 },
			{ access_token: "tok", refresh_token: "rt\nbar", expires_at: 0 },
			{ access_token: "tok", token_type: "Bearer\x00", expires_at: 0 },
			{ access_token: "tok", scope: "read\x7fwrite", expires_at: 0 },
		];
		for (const payload of badPayloads) {
			expect(() => saveTokens(payload, home)).toThrow(/invalid OAuth token state/);
		}
		expect(loadTokens(home)).toBeNull();
	});

	test("saveTokens validates gateway_base_url (rejects non-loopback http, creds, schemes, ctrl chars)", () => {
		const home = makeTempDir("nakata-store-gw-");
		for (const badUrl of [
			"http://evil.test/v1",
			"https://user:pass@gateway.example/cli-v1",
			"javascript:alert(1)",
			"https://gateway.example/cli-v1\r\n",
		]) {
			expect(() =>
				saveTokens({ access_token: "tok", expires_at: 0, gateway_base_url: badUrl }, home),
			).toThrow(/invalid OAuth token state/);
		}
		saveTokens(
			{ access_token: "tok", expires_at: 0, gateway_base_url: "http://127.0.0.1:8080/v1" },
			home,
		);
		expect(loadTokens(home)?.gateway_base_url).toBe("http://127.0.0.1:8080/v1");
	});

	test("loadTokens returns null for persisted files containing control chars or bad gateway_base_url", () => {
		const home = makeTempDir("nakata-store-badfile-");
		const dir = join(home, ".svelka");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const authFile = join(dir, "auth.json");

		for (const raw of [
			{ access_token: "tok\r\nX: 1", expires_at: 0 },
			{ access_token: "tok", refresh_token: "r\x00t", expires_at: 0 },
			{ access_token: "tok", token_type: "Bearer\n", expires_at: 0 },
			{ access_token: "tok", scope: "s\x1f", expires_at: 0 },
			{ access_token: "tok", expires_at: 0, gateway_base_url: "http://evil.test/v1" },
			{ access_token: "tok", expires_at: 0, gateway_base_url: "https://u:p@gateway.example/v1" },
		]) {
			writeFileSync(authFile, JSON.stringify(raw), "utf8");
			expect(loadTokens(home)).toBeNull();
		}
	});

	test("loadTokens returns null when .svelka directory is a symlink", () => {
		const home = makeTempDir("nakata-store-symdir-");
		const outside = makeTempDir("nakata-store-symdir-out-");
		writeFileSync(
			join(outside, "auth.json"),
			JSON.stringify({ access_token: "outside_tok", expires_at: 0 }),
			"utf8",
		);
		symlinkSync(outside, join(home, ".svelka"));
		expect(loadTokens(home)).toBeNull();
	});

	test("loadTokens returns null when auth.json is a symlink to another file", () => {
		const home = makeTempDir("nakata-store-symfile-");
		const outside = makeTempDir("nakata-store-symfile-out-");
		const outsideAuth = join(outside, "real-auth.json");
		writeFileSync(
			outsideAuth,
			JSON.stringify({ access_token: "leaked_tok", expires_at: 0 }),
			"utf8",
		);
		mkdirSync(join(home, ".svelka"), { recursive: true, mode: 0o700 });
		symlinkSync(outsideAuth, join(home, ".svelka", "auth.json"));
		expect(loadTokens(home)).toBeNull();
	});

	test("loadTokens returns null immediately without hanging on a FIFO named pipe", () => {
		if (process.platform === "win32") return;
		const home = makeTempDir("nakata-store-fifo-");
		const dir = join(home, ".svelka");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const fifoPath = join(dir, "auth.json");
		const mkfifo = spawnSync("mkfifo", [fifoPath]);
		if (mkfifo.status !== 0) return;

		const start = Date.now();
		const loaded = loadTokens(home);
		const elapsed = Date.now() - start;
		expect(loaded).toBeNull();
		expect(elapsed).toBeLessThan(1_000);
	});

	test("loadTokens returns null when auth.json exceeds 256 KiB", () => {
		const home = makeTempDir("nakata-store-big-");
		const dir = join(home, ".svelka");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const padding = " ".repeat(256 * 1024 + 64);
		writeFileSync(
			join(dir, "auth.json"),
			`{"access_token":"tok","expires_at":0}${padding}`,
			"utf8",
		);
		expect(loadTokens(home)).toBeNull();
	});

	test("loadTokens returns null when auth.json is a directory", () => {
		const home = makeTempDir("nakata-store-dirfile-");
		mkdirSync(join(home, ".svelka", "auth.json"), { recursive: true, mode: 0o700 });
		expect(loadTokens(home)).toBeNull();
	});

	test("saveTokens writes 0o600 auth.json inside 0o700 .svelka with zero leftover temp files", () => {
		const home = makeTempDir("nakata-store-atomic-");
		saveTokens(
			{
				access_token: "pst_atomic_ok",
				refresh_token: "rt_atomic_ok",
				expires_at: 1_900_000_000_000,
				token_type: "Bearer",
				scope: "inference offline_access",
				gateway_base_url: "https://gateway.example/cli-v1",
			},
			home,
		);
		const dir = join(home, ".svelka");
		const authFile = join(dir, "auth.json");
		expect(readdirSync(dir)).toEqual(["auth.json"]);
		if (process.platform !== "win32") {
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			expect(statSync(authFile).mode & 0o777).toBe(0o600);
		}
		expect(loadTokens(home)?.access_token).toBe("pst_atomic_ok");
	});

	test("saveTokens refuses symlink .svelka directory without writing to target", () => {
		const home = makeTempDir("nakata-store-save-symdir-");
		const outside = makeTempDir("nakata-store-save-symdir-out-");
		symlinkSync(outside, join(home, ".svelka"));
		expect(() => saveTokens({ access_token: "tok", expires_at: 0 }, home)).toThrow(
			/symlink|non-directory/i,
		);
		expect(readdirSync(outside)).toEqual([]);
	});

	test("saveTokens refuses existing symlink auth.json without overwriting target or leaving temp files", () => {
		const home = makeTempDir("nakata-store-save-symfile-");
		const outside = makeTempDir("nakata-store-save-symfile-out-");
		const victim = join(outside, "victim.json");
		writeFileSync(victim, "DO_NOT_OVERWRITE", "utf8");
		const dir = join(home, ".svelka");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		symlinkSync(victim, join(dir, "auth.json"));

		expect(() => saveTokens({ access_token: "tok", expires_at: 0 }, home)).toThrow(
			/symlink|non-regular/i,
		);
		expect(readFileSync(victim, "utf8")).toBe("DO_NOT_OVERWRITE");
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	test("saveTokens refuses when auth.json is a directory or FIFO", () => {
		const home = makeTempDir("nakata-store-save-nonreg-");
		const dir = join(home, ".svelka");
		mkdirSync(join(dir, "auth.json"), { recursive: true, mode: 0o700 });
		expect(() => saveTokens({ access_token: "tok", expires_at: 0 }, home)).toThrow(
			/symlink|non-regular/i,
		);
		if (process.platform !== "win32") {
			const fifoHome = makeTempDir("nakata-store-save-fifo-");
			mkdirSync(join(fifoHome, ".svelka"), { recursive: true, mode: 0o700 });
			const fifo = join(fifoHome, ".svelka", "auth.json");
			const mkfifo = spawnSync("mkfifo", [fifo]);
			if (mkfifo.status === 0) {
				expect(() => saveTokens({ access_token: "tok", expires_at: 0 }, fifoHome)).toThrow(
					/symlink|non-regular/i,
				);
			}
		}
	});

	test("clearTokens unlinks regular file or symlink without touching target, and refuses directories", () => {
		const home = makeTempDir("nakata-store-clear-");
		const outside = makeTempDir("nakata-store-clear-out-");
		const victim = join(outside, "keep.json");
		writeFileSync(victim, "KEEP", "utf8");

		// Regular file
		saveTokens({ access_token: "tok", expires_at: 0 }, home);
		clearTokens(home);
		expect(existsSync(join(home, ".svelka", "auth.json"))).toBe(false);

		// Symlink auth.json -> only symlink removed, target stays intact
		symlinkSync(victim, join(home, ".svelka", "auth.json"));
		clearTokens(home);
		expect(existsSync(victim)).toBe(true);
		expect(readFileSync(victim, "utf8")).toBe("KEEP");
		expect(() => lstatSync(join(home, ".svelka", "auth.json"))).toThrow();

		// Directory auth.json -> refused (stays intact)
		mkdirSync(join(home, ".svelka", "auth.json"), { mode: 0o700 });
		clearTokens(home);
		expect(lstatSync(join(home, ".svelka", "auth.json")).isDirectory()).toBe(true);
	});

	test("clearTokens refuses to traverse a symlinked .svelka directory", () => {
		const home = makeTempDir("nakata-store-clear-symdir-");
		const outside = makeTempDir("nakata-store-clear-symdir-out-");
		const targetFile = join(outside, "auth.json");
		writeFileSync(targetFile, "SAFE_TARGET", "utf8");
		symlinkSync(outside, join(home, ".svelka"));

		clearTokens(home);
		expect(existsSync(targetFile)).toBe(true);
		expect(readFileSync(targetFile, "utf8")).toBe("SAFE_TARGET");
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. Interactive Loopback Login Hardening (src/auth/login.ts)
// ═══════════════════════════════════════════════════════════════════════════════

describe("src/auth/login.ts hardening", () => {
	test("openInBrowser refuses dangerous URL schemes without spawning", () => {
		for (const bad of [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"smb://attacker.test/share",
			"ftp://attacker.test/file",
			"data:text/html,<script>alert(1)</script>",
		]) {
			expect(openInBrowser(bad)).toBe(false);
		}
	});

	test("openInBrowser refuses flag strings, non-loopback http, credentials, and control chars", () => {
		for (const bad of [
			"-a Calculator",
			"--help",
			"http://evil.test/phish",
			"https://user:pass@gateway.example/cli-authorize",
			"https://gateway.example/cli-authorize\r\nfoo",
			"https://gateway.example/\x00bad",
			"",
		]) {
			expect(openInBrowser(bad)).toBe(false);
		}
	});

	test("safeStateEqual performs constant-time equality across matching and mismatching inputs", () => {
		expect(safeStateEqual("abc123_-XYZ", "abc123_-XYZ")).toBe(true);
		expect(safeStateEqual("", "")).toBe(true);
		expect(safeStateEqual("abc123_-XYZ", "abc123_-XYz")).toBe(false);
		expect(safeStateEqual("short", "much-longer-state-value")).toBe(false);
		expect(safeStateEqual("prefix", "prefix-extra")).toBe(false);
		expect(safeStateEqual("a", "")).toBe(false);
	});

	test("loginWithLoopback validates authorizeUrl and tokenUrl before binding a loopback server", async () => {
		const port = await freeLoopbackPort();
		let browserCalled = false;
		const badConfigs: OAuthConfig[] = [
			{
				authorizeUrl: "http://evil.test/authorize",
				tokenUrl: "https://gateway.example/cli-token",
				clientId: "cid",
				redirectUri: `http://127.0.0.1:${port}/callback`,
				scopes: ["inference"],
			},
			{
				authorizeUrl: "https://gateway.example/cli-authorize",
				tokenUrl: "http://evil.test/token",
				clientId: "cid",
				redirectUri: `http://127.0.0.1:${port}/callback`,
				scopes: ["inference"],
			},
			{
				authorizeUrl: "https://u:p@gateway.example/cli-authorize",
				tokenUrl: "https://gateway.example/cli-token",
				clientId: "cid",
				redirectUri: `http://127.0.0.1:${port}/callback`,
				scopes: ["inference"],
			},
		];
		for (const cfg of badConfigs) {
			await expect(
				loginWithLoopback(cfg, {
					timeoutMs: 2000,
					openBrowser: () => {
						browserCalled = true;
					},
				}),
			).rejects.toThrow();
		}
		expect(browserCalled).toBe(false);
	});

	test("loginWithLoopback rejects unsafe redirectUri values", async () => {
		const base: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: "http://127.0.0.1:8765/callback",
			scopes: ["inference"],
		};
		for (const badRedirect of [
			"https://127.0.0.1:8765/callback",
			"http://0.0.0.0:8765/callback",
			"http://user:pass@127.0.0.1:8765/callback",
			"http://127.0.0.1:8765/callback\r\n",
		]) {
			await expect(
				loginWithLoopback({ ...base, redirectUri: badRedirect }, { timeoutMs: 2000 }),
			).rejects.toThrow();
		}
	});

	test("loopback callback rejects POST with 405, Allow: GET, and security headers without aborting login", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-405-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference"],
		};
		const originalFetch = globalThis.fetch;
		const postObs: {
			status: number;
			allow: string | null;
			cache: string | null;
			conn: string | null;
		} = { status: 0, allow: null, cache: null, conn: null };

		await withMockFetch(
			async (input, init) => {
				if (String(input) === cfg.tokenUrl) {
					return Response.json({ access_token: "tok_after_405", expires_in: 3600 });
				}
				return originalFetch(input, init);
			},
			async () => {
				const tokens = await loginWithLoopback(cfg, {
					home,
					timeoutMs: 5000,
					openBrowser: (authUrl) => {
						const state = new URL(authUrl).searchParams.get("state") ?? "";
						void (async () => {
							const postRes = await originalFetch(
								`http://127.0.0.1:${port}/callback?code=x&state=${encodeURIComponent(state)}`,
								{ method: "POST" },
							);
							postObs.status = postRes.status;
							postObs.allow = postRes.headers.get("allow");
							postObs.cache = postRes.headers.get("cache-control");
							postObs.conn = postRes.headers.get("connection");
							await postRes.text();

							const okRes = await originalFetch(
								`http://127.0.0.1:${port}/callback?code=good-code&state=${encodeURIComponent(state)}`,
							);
							await okRes.text();
						})();
					},
				});
				expect(tokens.access_token).toBe("tok_after_405");
			},
		);
		expect(postObs.status).toBe(405);
		expect(postObs.allow).toBe("GET");
		expect(postObs.cache).toBe("no-store");
		expect(postObs.conn?.toLowerCase()).toBe("close");
	});

	test("loopback callback returns 414 for URL > 32 KiB without aborting login", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-414-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference"],
		};
		const originalFetch = globalThis.fetch;
		const longObs: { status: number; csp: string | null } = { status: 0, csp: null };

		await withMockFetch(
			async (input, init) => {
				if (String(input) === cfg.tokenUrl) {
					return Response.json({ access_token: "tok_after_414", expires_in: 3600 });
				}
				return originalFetch(input, init);
			},
			async () => {
				const tokens = await loginWithLoopback(cfg, {
					home,
					timeoutMs: 5000,
					openBrowser: (authUrl) => {
						const state = new URL(authUrl).searchParams.get("state") ?? "";
						void (async () => {
							const oversized = `http://127.0.0.1:${port}/callback?pad=${"a".repeat(33 * 1024)}&state=${encodeURIComponent(state)}`;
							const res414 = await originalFetch(oversized);
							longObs.status = res414.status;
							longObs.csp = res414.headers.get("content-security-policy");
							await res414.text();

							const okRes = await originalFetch(
								`http://127.0.0.1:${port}/callback?code=good-code&state=${encodeURIComponent(state)}`,
							);
							await okRes.text();
						})();
					},
				});
				expect(tokens.access_token).toBe("tok_after_414");
			},
		);
		expect(longObs.status).toBe(414);
		expect(longObs.csp).toBe("default-src 'none'");
	});

	test("loopback callback returns 404 on wrong path and 400 on CSRF state mismatch even with ?error=", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-csrf-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference"],
		};
		const originalFetch = globalThis.fetch;
		let status404 = 0;
		let statusCsrf = 0;

		await withMockFetch(
			async (input, init) => {
				if (String(input) === cfg.tokenUrl) {
					return Response.json({ access_token: "tok_after_csrf", expires_in: 3600 });
				}
				return originalFetch(input, init);
			},
			async () => {
				const tokens = await loginWithLoopback(cfg, {
					home,
					timeoutMs: 5000,
					openBrowser: (authUrl) => {
						const state = new URL(authUrl).searchParams.get("state") ?? "";
						void (async () => {
							const r404 = await originalFetch(`http://127.0.0.1:${port}/wrong-path`);
							status404 = r404.status;
							await r404.text();

							const rCsrf = await originalFetch(
								`http://127.0.0.1:${port}/callback?error=access_denied&state=WRONG_NONCE`,
							);
							statusCsrf = rCsrf.status;
							await rCsrf.text();

							const okRes = await originalFetch(
								`http://127.0.0.1:${port}/callback?code=real-code&state=${encodeURIComponent(state)}`,
							);
							await okRes.text();
						})();
					},
				});
				expect(tokens.access_token).toBe("tok_after_csrf");
			},
		);
		expect(status404).toBe(404);
		expect(statusCsrf).toBe(400);
	});

	test("loopback callback emits full security headers on 200 success and persists 0o600 tokens end-to-end", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-e2e-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "svelka-cli",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference", "offline_access"],
		};
		const originalFetch = globalThis.fetch;
		let capturedRedirect: RequestRedirect | undefined;
		let headers200: Record<string, string | null> = {};
		let status200 = 0;
		let callbackDone: Promise<void> | undefined;

		await withMockFetch(
			async (input, init) => {
				if (String(input) === cfg.tokenUrl) {
					capturedRedirect = init?.redirect;
					return Response.json({
						access_token: "pst_e2e_secure_token",
						refresh_token: "rt_e2e_secure",
						expires_in: 3600,
						token_type: "Bearer",
						scope: "inference offline_access",
					});
				}
				return originalFetch(input, init);
			},
			async () => {
				const stored = await loginWithLoopback(cfg, {
					home,
					gatewayBaseUrl: "https://gateway.example/cli-v1",
					now: 1_700_000_000_000,
					timeoutMs: 5000,
					openBrowser: (authUrl) => {
						const state = new URL(authUrl).searchParams.get("state") ?? "";
						callbackDone = (async () => {
							const res = await originalFetch(
								`http://127.0.0.1:${port}/callback?code=valid-auth-code&state=${encodeURIComponent(state)}`,
							);
							status200 = res.status;
							headers200 = {
								cacheControl: res.headers.get("cache-control"),
								xContentTypeOptions: res.headers.get("x-content-type-options"),
								referrerPolicy: res.headers.get("referrer-policy"),
								csp: res.headers.get("content-security-policy"),
								connection: res.headers.get("connection"),
							};
							await res.text();
						})();
					},
				});
				expect(stored.access_token).toBe("pst_e2e_secure_token");
				expect(stored.gateway_base_url).toBe("https://gateway.example/cli-v1");
			},
		);
		await callbackDone;

		expect(capturedRedirect).toBe("error");
		expect(status200).toBe(200);
		expect(headers200.cacheControl).toBe("no-store");
		expect(headers200.xContentTypeOptions).toBe("nosniff");
		expect(headers200.referrerPolicy).toBe("no-referrer");
		expect(headers200.csp).toBe("default-src 'none'");
		expect(headers200.connection?.toLowerCase()).toBe("close");
		const persisted = loadTokens(home);
		expect(persisted?.access_token).toBe("pst_e2e_secure_token");
		if (process.platform !== "win32") {
			expect(statSync(join(home, ".svelka", "auth.json")).mode & 0o777).toBe(0o600);
		}
	});

	test("loopback login rejects cleanly when provider returns ?error= with valid state", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-err-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference"],
		};
		const errObs: { status: number; cache: string | null } = { status: 0, cache: null };
		let callbackDone: Promise<void> | undefined;
		await expect(
			loginWithLoopback(cfg, {
				home,
				timeoutMs: 5000,
				openBrowser: (authUrl) => {
					const state = new URL(authUrl).searchParams.get("state") ?? "";
					callbackDone = (async () => {
						const res = await fetch(
							`http://127.0.0.1:${port}/callback?error=access_denied&state=${encodeURIComponent(state)}`,
						);
						errObs.status = res.status;
						errObs.cache = res.headers.get("cache-control");
						await res.text();
					})();
				},
			}),
		).rejects.toThrow("authorization denied by provider");
		await callbackDone;
		expect(errObs.status).toBe(400);
		expect(errObs.cache).toBe("no-store");
	});

	test("loopback login rejects cleanly when callback has valid state but missing or oversized code", async () => {
		const port = await freeLoopbackPort();
		const home = makeTempDir("nakata-login-nocode-");
		const cfg: OAuthConfig = {
			authorizeUrl: "https://gateway.example/cli-authorize",
			tokenUrl: "https://gateway.example/cli-token",
			clientId: "cid",
			redirectUri: `http://127.0.0.1:${port}/callback`,
			scopes: ["inference"],
		};
		await expect(
			loginWithLoopback(cfg, {
				home,
				timeoutMs: 5000,
				openBrowser: (authUrl) => {
					const state = new URL(authUrl).searchParams.get("state") ?? "";
					void fetch(
						`http://127.0.0.1:${port}/callback?code=${"x".repeat(17 * 1024)}&state=${encodeURIComponent(state)}`,
					).catch(() => {});
				},
			}),
		).rejects.toThrow("callback missing or invalid authorization code");
	});
});
