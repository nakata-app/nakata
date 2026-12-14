// Security scanner, Hermes subprocess bridge.
// Generates a dynamic scope.yaml, invokes hermes_cli, parses JSON output.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface HermesConfig {
	target: string;
	projectDir: string;
	routes: Array<{ method: string; path: string }>;
	vulnHints: string[];
	live?: boolean;
	outDir?: string;
	maxTurns?: number;
}

export interface HermesResult {
	findings: number;
	skipped: number;
	appType: string;
	reportMd: string;
	reportJson: unknown;
	rawOutput: string;
	reportPath: string;
}

export interface HermesProcessResult {
	stdout: string;
	stderr: string;
	code: number;
}

export interface HermesRunOptions {
	pythonCommand?: string;
	cwd?: string;
	timeoutMs?: number;
	runProcess?: (
		file: string,
		args: string[],
		cwd: string,
		env: NodeJS.ProcessEnv,
		timeout: number,
	) => Promise<HermesProcessResult>;
}

export const MAX_ROUTES = 500;
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const MAX_VULN_HINTS = 3;
const DEFAULT_MAX_TURNS = 20;
const MIN_MAX_TURNS = 1;
const MAX_MAX_TURNS = 100;
const DEFAULT_TIMEOUT_MS = 120_000;
const FORCE_KILL_ESCALATION_MS = 1_500;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;
const UNSAFE_OUTPUT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const VULN_HINT_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function hermesRoot(): string {
	const candidates = [
		join(homedir(), "Projects", "hermes"),
		join(homedir(), "hermes"),
	];
	for (const c of candidates) {
		if (existsSync(join(c, "mythos"))) return c;
	}
	return join(homedir(), "Projects", "hermes");
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeOutputControlChars(text: string): string {
	return text.replace(UNSAFE_OUTPUT_CONTROL_RE, "");
}

export function validateHermesTarget(target: string): string {
	if (typeof target !== "string" || CONTROL_CHAR_RE.test(target)) {
		throw new Error("Invalid Hermes target URL: control characters are not allowed.");
	}
	const trimmed = target.trim();
	if (!trimmed) {
		throw new Error("Invalid Hermes target URL: must be a valid http:// or https:// URL.");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("Invalid Hermes target URL: must be a valid http:// or https:// URL.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(
			`Invalid Hermes target URL protocol "${parsed.protocol}": only http: and https: are allowed.`,
		);
	}
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		/^https?:\/\/[^/?#]*@/i.test(trimmed)
	) {
		throw new Error("Invalid Hermes target URL: embedded credentials are not allowed.");
	}
	if (!parsed.hostname) {
		throw new Error("Invalid Hermes target URL: hostname is required.");
	}
	return trimmed;
}

export function sanitizeVulnHints(hints: readonly string[]): string[] {
	if (!Array.isArray(hints)) return [];
	const seen = new Set<string>();
	const sanitized: string[] = [];
	for (const raw of hints) {
		if (typeof raw !== "string") continue;
		if (!VULN_HINT_TOKEN_RE.test(raw)) continue;
		const key = raw.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		sanitized.push(raw);
		if (sanitized.length >= MAX_VULN_HINTS) break;
	}
	return sanitized;
}

export function clampMaxTurns(maxTurns?: number): number {
	if (typeof maxTurns !== "number" || !Number.isFinite(maxTurns) || maxTurns <= 0) {
		return DEFAULT_MAX_TURNS;
	}
	const whole = Math.floor(maxTurns);
	if (whole < MIN_MAX_TURNS) return DEFAULT_MAX_TURNS;
	return Math.min(MAX_MAX_TURNS, whole);
}

export function generateScopeYaml(
	target: string,
	routes: ReadonlyArray<{ path: string }>,
): string {
	const validatedTarget = validateHermesTarget(target);
	const hostname = new URL(validatedTarget).hostname;
	const hostPattern = JSON.stringify(escapeRegex(hostname));

	const allowedPaths: string[] = [];
	const seenPaths = new Set<string>();
	if (Array.isArray(routes)) {
		for (const route of routes) {
			if (!route || typeof route.path !== "string") continue;
			if (!route.path || CONTROL_CHAR_RE.test(route.path)) continue;
			if (seenPaths.has(route.path)) continue;
			seenPaths.add(route.path);
			allowedPaths.push(escapeRegex(route.path));
			if (allowedPaths.length >= MAX_ROUTES) break;
		}
	}

	const pathAllow =
		allowedPaths.length > 0
			? allowedPaths.map((pattern) => `      - ${JSON.stringify(pattern)}`).join("\n")
			: `      - ${JSON.stringify("^/.*")}`;

	return `programs:
  - program: svelka-security-scan
    host_pattern: ${hostPattern}
    path_allow:
${pathAllow}
    path_deny:
      - "/admin"
      - "/__internal"
    max_rps: 1.0
    notes: |
      Generated by Nakata /security command.
      Live requires --live AND HERMES_LIVE=1.
`;
}

function assertSafeOutputDir(outputDir: string): void {
	if (typeof outputDir !== "string" || !outputDir || outputDir.includes("\0")) {
		throw new Error("Invalid Hermes output directory path.");
	}
	let existed = false;
	try {
		const stat = lstatSync(outputDir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to use symlink or non-directory output path: ${outputDir}`);
		}
		existed = true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (!existed) {
		mkdirSync(outputDir, { recursive: true, mode: 0o700 });
	}
	const postStat = lstatSync(outputDir);
	if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
		throw new Error(`Refusing to use symlink or non-directory output path: ${outputDir}`);
	}
}

function assertRegularOrMissing(filePath: string, label: string): void {
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error(`Refusing to use symlink or non-regular ${label} path: ${filePath}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

function writeFileAtomically(
	dir: string,
	targetPath: string,
	prefix: string,
	content: string,
): void {
	const dirStat = lstatSync(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Refusing to write into symlink or non-directory path: ${dir}`);
	}
	assertRegularOrMissing(targetPath, prefix);

	const tmpPath = join(dir, `.${prefix}-${randomBytes(12).toString("hex")}.tmp`);
	const payload = Buffer.from(content, "utf8");
	const openFlags =
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	let fd: number | undefined;
	try {
		fd = openSync(tmpPath, openFlags, 0o600);
		fchmodSync(fd, 0o600);
		let offset = 0;
		while (offset < payload.length) {
			offset += writeSync(fd, payload, offset, payload.length - offset);
		}
		closeSync(fd);
		fd = undefined;
		renameSync(tmpPath, targetPath);
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
		try {
			unlinkSync(tmpPath);
		} catch {
			/* ignore cleanup errors */
		}
		throw err;
	}
}

function readBoundedReportFile(filePath: string, maxBytes: number): string | null {
	let fd: number | undefined;
	try {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(filePath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw err;
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error(`Refusing to read symlink or non-regular file: ${filePath}`);
		}
		if (stat.size > maxBytes) {
			throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes: ${filePath}`);
		}
		const openFlags =
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		try {
			fd = openSync(filePath, openFlags);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw err;
		}
		const fstat = fstatSync(fd);
		if (!fstat.isFile()) {
			throw new Error(`Refusing to read non-regular file: ${filePath}`);
		}
		if (fstat.size > maxBytes) {
			throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes: ${filePath}`);
		}
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (
			let bytesRead = readSync(fd, scratch, 0, scratch.length, null);
			bytesRead > 0;
			bytesRead = readSync(fd, scratch, 0, scratch.length, null)
		) {
			total += bytesRead;
			if (total > maxBytes) {
				throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes: ${filePath}`);
			}
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
	}
}

export async function runHermes(
	config: HermesConfig,
	options: HermesRunOptions = {},
): Promise<HermesResult> {
	const target = validateHermesTarget(config.target);
	const scopeYaml = generateScopeYaml(target, config.routes);

	const root = options.cwd ?? hermesRoot();
	let outDir: string;
	if (config.outDir !== undefined) {
		assertSafeOutputDir(config.outDir);
		outDir = config.outDir;
	} else {
		outDir = mkdtempSync(join(tmpdir(), "svelka-security-"));
		chmodSync(outDir, 0o700);
	}

	const scopePath = join(outDir, "scope.yaml");
	const outMd = join(outDir, "report.md");
	const outJson = join(outDir, "report.json");

	assertRegularOrMissing(outJson, "JSON report");
	assertRegularOrMissing(outMd, "Markdown report");
	writeFileAtomically(outDir, scopePath, "scope", scopeYaml);

	const args = [
		"-m",
		"hermes_cli",
		"run",
		"--target",
		target,
		"--scope",
		scopePath,
		"--program",
		"svelka-security-scan",
		"--baseline-samples",
		"2",
		"--threshold",
		"0.35",
		"--out-md",
		outMd,
		"--out-json",
		outJson,
	];

	// Agent mode with LLM for smarter probing
	const vulnHints = sanitizeVulnHints(config.vulnHints);
	if (vulnHints.length > 0) {
		args.push("--llm", "--llm-hint", vulnHints.join(","));
		args.push("--agent", "--agent-budget", String(clampMaxTurns(config.maxTurns)));
	}

	if (config.live) {
		args.push("--live");
	}

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PYTHONPATH: root,
	};
	if (config.live) {
		env.HERMES_LIVE = "1";
	} else {
		delete env.HERMES_LIVE;
	}

	const command = options.pythonCommand ?? "python3";
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const runner = options.runProcess ?? runProcess;

	const result = await runner(command, args, root, env, timeoutMs);
	const rawOutput = sanitizeOutputControlChars(result.stdout + result.stderr);
	if (result.code !== 0) {
		const detail = rawOutput.trim().slice(-2_000) || `exit code ${result.code}`;
		throw new Error(`Hermes scan failed: ${detail}`);
	}

	let reportJson: unknown = {};
	try {
		const jsonText = readBoundedReportFile(outJson, MAX_REPORT_BYTES) ?? "{}";
		reportJson = JSON.parse(jsonText);
	} catch (error) {
		throw new Error(
			`Hermes produced an invalid JSON report: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (reportJson === null || typeof reportJson !== "object" || Array.isArray(reportJson)) {
		throw new Error("Hermes produced an invalid JSON report: expected a JSON object.");
	}

	let reportMd = "";
	try {
		reportMd = readBoundedReportFile(outMd, MAX_REPORT_BYTES) ?? "";
	} catch (error) {
		throw new Error(
			`Hermes report could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const data = reportJson as Record<string, unknown>;
	if (typeof data.findings !== "number" || !Number.isFinite(data.findings)) {
		throw new Error("Hermes report is missing a numeric findings count.");
	}

	return {
		findings: data.findings,
		skipped:
			typeof data.skipped_below_threshold === "number" ? data.skipped_below_threshold : 0,
		appType: typeof data.app_type === "string" ? data.app_type : "unknown",
		reportMd,
		reportJson,
		rawOutput,
		reportPath: outMd,
	};
}

function isProcessGroupAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number" || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function createBoundedCollector(maxBytes: number): {
	push: (chunk: Buffer) => void;
	toString: () => string;
} {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	return {
		push(chunk: Buffer): void {
			if (totalBytes >= maxBytes || chunk.length === 0) return;
			const remaining = maxBytes - totalBytes;
			if (chunk.length <= remaining) {
				chunks.push(Buffer.from(chunk));
				totalBytes += chunk.length;
			} else {
				chunks.push(Buffer.from(chunk.subarray(0, remaining)));
				totalBytes = maxBytes;
			}
		},
		toString(): string {
			return Buffer.concat(chunks, totalBytes).toString("utf8");
		},
	};
}

export function runProcess(
	file: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
	maxOutputBytes: number = MAX_OUTPUT_BYTES,
): Promise<HermesProcessResult> {
	const effectiveTimeout =
		Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
	const effectiveMaxOutput =
		Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
			? Math.floor(maxOutputBytes)
			: MAX_OUTPUT_BYTES;

	return new Promise((resolve, reject) => {
		const detached = process.platform !== "win32";
		const child = spawn(file, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached,
		});
		const stdout = createBoundedCollector(effectiveMaxOutput);
		const stderr = createBoundedCollector(effectiveMaxOutput);
		let settled = false;
		let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

		const clearForceKillTimer = (): void => {
			if (forceKillTimer !== null) {
				clearTimeout(forceKillTimer);
				forceKillTimer = null;
			}
		};

		const sendSignal = (sig: NodeJS.Signals): void => {
			if (detached && typeof child.pid === "number" && child.pid > 0) {
				try {
					process.kill(-child.pid, sig);
					return;
				} catch {
					/* fall back to direct child kill */
				}
			}
			try {
				child.kill(sig);
			} catch {
				/* already gone */
			}
		};

		const timer = setTimeout(() => {
			sendSignal("SIGTERM");
			forceKillTimer = setTimeout(() => {
				forceKillTimer = null;
				sendSignal("SIGKILL");
			}, FORCE_KILL_ESCALATION_MS);
			forceKillTimer.unref?.();
			if (!settled) {
				settled = true;
				reject(new Error(`Hermes scan timed out after ${effectiveTimeout}ms.`));
			}
		}, effectiveTimeout);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr.push(chunk);
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			clearForceKillTimer();
			if (!settled) {
				settled = true;
				reject(new Error(`Hermes could not start: ${error.message}`));
			}
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (!detached || !isProcessGroupAlive(child.pid)) {
				clearForceKillTimer();
			}
			if (!settled) {
				settled = true;
				resolve({
					stdout: stdout.toString(),
					stderr: stderr.toString(),
					code: code ?? 1,
				});
			}
		});
	});
}
