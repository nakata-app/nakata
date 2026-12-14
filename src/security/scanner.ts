// Hybrid security scanner: Nakata performs native white-box source analysis;
// Hermes optionally validates the running HTTP surface after explicit consent.

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { startDevServer } from "./devserver.ts";
import { type ExtractResult, extractProject } from "./extractor.ts";
import { type HermesResult, runHermes } from "./hermes.ts";
import { runSourceScan, type SourceScanResult, type SourceTarget } from "./source.ts";

export interface ScanConfig {
	projectDir: string;
	outputDir?: string;
	targetUrl?: string;
	live?: boolean;
	dryRun?: boolean;
	mode?: "standard" | "deep";
	sourceTarget?: SourceTarget;
	sourceModel?: string;
	maxCostUsd?: number;
	maxTurns?: number;
}

export interface ScanResult {
	extract: ExtractResult | null;
	source: SourceScanResult;
	hermes: HermesResult | null;
	reportPath: string;
	summary: string;
}

export interface ScanDependencies {
	extractProject: typeof extractProject;
	runSourceScan: typeof runSourceScan;
	runHermes: typeof runHermes;
	startDevServer: typeof startDevServer;
}

const DEFAULT_DEPENDENCIES: ScanDependencies = {
	extractProject,
	runSourceScan,
	runHermes,
	startDevServer,
};

const MAX_SAFE_NAME_LENGTH = 64;
const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function validateLiveTargetUrl(raw: string): string {
	if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw)) {
		throw new Error("Invalid live target URL: control characters are not allowed.");
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("Invalid live target URL: must be a valid http:// or https:// URL.");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("Invalid live target URL: must be a valid http:// or https:// URL.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(
			`Invalid live target URL protocol "${parsed.protocol}": only http: and https: are allowed.`,
		);
	}
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		/^https?:\/\/[^/?#]*@/i.test(trimmed)
	) {
		throw new Error("Invalid live target URL: embedded credentials are not allowed.");
	}
	if (!parsed.hostname) {
		throw new Error("Invalid live target URL: hostname is required.");
	}
	return trimmed;
}

function assertSafeOutputDir(outputDir: string): void {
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

function writeReportAtomically(outputDir: string, reportPath: string, content: string): void {
	const dirStat = lstatSync(outputDir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Refusing to write report into symlink or non-directory path: ${outputDir}`);
	}
	try {
		const existing = lstatSync(reportPath);
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new Error(`Refusing to overwrite symlink or non-regular report path: ${reportPath}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	const tmpPath = join(outputDir, `.report-${randomBytes(12).toString("hex")}.tmp`);
	const payload = Buffer.from(content, "utf8");
	const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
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
		renameSync(tmpPath, reportPath);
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

export async function runSecurityScan(
	config: ScanConfig,
	dependencies: ScanDependencies = DEFAULT_DEPENDENCIES,
): Promise<ScanResult> {
	let targetUrl =
		config.live && !config.dryRun && config.targetUrl
			? validateLiveTargetUrl(config.targetUrl)
			: config.targetUrl;

	const outputDir = config.outputDir ?? defaultScanDir(config.projectDir);
	const sourceDir = join(outputDir, "source");
	const liveDir = join(outputDir, "live");
	assertSafeOutputDir(outputDir);

	const source = await dependencies.runSourceScan({
		projectDir: config.projectDir,
		outputDir: sourceDir,
		target: config.sourceTarget ?? "repository",
		mode: config.mode ?? "standard",
		maxCostUsd: config.maxCostUsd,
		dryRun: config.dryRun,
		model: config.sourceModel,
	});

	let devServer: { url: string; kill: () => void } | null = null;
	let hermes: HermesResult | null = null;
	let extract: ExtractResult | null = null;

	if (config.live && !config.dryRun) {
		extract = dependencies.extractProject(config.projectDir);
		if (!targetUrl) {
			devServer = await dependencies.startDevServer(config.projectDir);
			if (!devServer) {
				throw new Error("Could not start the dev server. Provide an explicit URL with /security --live https://...");
			}
			targetUrl = devServer.url;
		}

		try {
			hermes = await dependencies.runHermes({
				target: targetUrl,
				projectDir: config.projectDir,
				routes: extract.routes,
				vulnHints: extract.vulnHints,
				live: !config.dryRun,
				outDir: liveDir,
				maxTurns: config.maxTurns ?? 20,
			});
		} finally {
			devServer?.kill();
		}
	}

	const reportPath = join(outputDir, "report.md");
	const report = combinedReport(source, hermes, targetUrl);
	writeReportAtomically(outputDir, reportPath, report);

	const lines = [
		`Security scan: ${config.projectDir}`,
		`Source: ${source.findings} finding(s), coverage ${source.coverage}`,
		...(source.costUsd === null ? [] : [`Estimated source cost: $${source.costUsd.toFixed(2)}`]),
		...(hermes === null
			? ["Live validation: not requested"]
			: [`Live validation: ${hermes.findings} finding(s), ${hermes.skipped} below threshold`]),
		`Report: ${reportPath}`,
	];
	if (config.dryRun) lines.push("Dry-run: inputs were checked; no live HTTP probes were sent.");

	return { extract, source, hermes, reportPath, summary: lines.join("\n") };
}

export function defaultScanDir(projectDir: string): string {
	const identity = createHash("sha256").update(projectDir).digest("hex").slice(0, 10);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return join(homedir(), ".svelka", "security", `${safeName(basename(projectDir))}-${identity}`, stamp);
}

export function safeName(value: string): string {
	const sanitized = value
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "")
		.slice(0, MAX_SAFE_NAME_LENGTH)
		.replace(/^[.-]+|[.-]+$/g, "");
	return sanitized || "project";
}

function combinedReport(
	source: SourceScanResult,
	hermes: HermesResult | null,
	targetUrl: string | undefined,
): string {
	const sourceBody = source.reportPath ? readText(source.reportPath) : "";
	const liveBody = hermes?.reportMd ?? "";
	return [
		"# Nakata Hybrid Security Report",
		"",
		`- Source findings: ${source.findings}`,
		`- Source coverage: ${source.coverage}`,
		`- Live findings: ${hermes?.findings ?? "not requested"}`,
		...(targetUrl === undefined ? [] : [`- Live target: ${targetUrl}`]),
		"",
		"## Source analysis",
		"",
		sourceBody || (source.dryRun ? "Preflight completed; source scan was not executed." : `Full report: ${source.reportPath}`),
		"",
		"## Live validation",
		"",
		liveBody || "Not requested.",
		"",
	].join("\n");
}

function readText(path: string): string {
	const fallback = `Full report: ${path}`;
	let fd: number | undefined;
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_REPORT_BYTES) {
			return fallback;
		}
		const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(path, openFlags);
		const fstat = fstatSync(fd);
		if (!fstat.isFile() || fstat.size > MAX_REPORT_BYTES) {
			return fallback;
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
			if (total > MAX_REPORT_BYTES) return fallback;
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} catch {
		return fallback;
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
