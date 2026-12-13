// Nakata-native completed scan contract.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MAX_PRIOR_ARTIFACT_BYTES = 8 * 1024 * 1024;

export type Severity = "critical" | "high" | "medium" | "low" | "informational";
export type Confidence = "high" | "medium" | "low";
export type ValidationDisposition = "reportable" | "suppressed" | "not_applicable" | "deferred";
export type AttackDecision = "report" | "ignore" | "deferred";

export interface ThreatModel {
	summary: string;
	assets: string[];
	trustBoundaries: string[];
	attackerCapabilities: string[];
	securityObjectives: string[];
	assumptions: string[];
}

export interface FindingLocation {
	path: string;
	startLine: number;
	endLine?: number;
	role?: string;
}

export interface Candidate {
	candidateId: string;
	ruleId: string;
	title: string;
	summary: string;
	category: string;
	cwe: string[];
	locations: FindingLocation[];
	evidence: string;
	remediation: string;
	discoveryPass: number;
}

export interface ValidationDecision {
	candidateId: string;
	disposition: ValidationDisposition;
	rationale: string;
	confidence: Confidence;
	counterevidence: string;
}

export interface AttackPathDecision {
	candidateId: string;
	decision: AttackDecision;
	severity: Severity;
	severityRationale: string;
	attackPath: string[];
	preconditions: string[];
	counterevidence: string;
}

export interface CoverageExclusion {
	path: string;
	reason: string;
}

export interface ArtifactInput {
	scanId: string;
	startedAt: string;
	completedAt: string;
	projectDir: string;
	outputDir: string;
	displayName: string;
	target: {
		kind: "git_revision" | "git_worktree" | "git_diff" | "directory_snapshot";
		targetId: string;
		revision?: string;
		baseRevision?: string;
		headRevision?: string;
		snapshotDigest: string;
	};
	mode: "repository" | "working_tree" | "diff" | "deep_repository";
	includePaths: string[];
	files: string[];
	reviewedFiles: Set<string>;
	exclusions: CoverageExclusion[];
	deferred: { id: string; reason: string; paths?: string[] }[];
	openQuestions: { question: string; followUpPrompt?: string }[];
	threatModel: ThreatModel | null;
	candidates: Candidate[];
	validations: Map<string, ValidationDecision>;
	attackPaths: Map<string, AttackPathDecision>;
	costUsd: number;
	model: string;
}

export interface ArtifactResult {
	findings: number;
	coverage: "complete" | "partial" | "unknown";
	reportPath: string;
	sarifPath: string;
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
	const cleaned = text.replace(/```(?:json)?\s*/gi, "").replace(/```\s*/g, "").trim();
	if (!cleaned) return null;
	try {
		const whole: unknown = JSON.parse(cleaned);
		return isRecord(whole) ? whole : null;
	} catch {
		// Fall through when JSON is wrapped in surrounding prose.
	}
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	try {
		const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
		return isRecord(parsed) ? parsed : null;
	} catch {
		return extractFirstBalancedJsonObject(cleaned);
	}
}

function extractFirstBalancedJsonObject(text: string): Record<string, unknown> | null {
	let searchFrom = 0;
	let totalSteps = 0;
	const maxTotalSteps = text.length * 2 + 1024;
	while (searchFrom < text.length && totalSteps < maxTotalSteps) {
		const start = text.indexOf("{", searchFrom);
		if (start === -1) return null;
		let depth = 0;
		let inString = false;
		let escaped = false;
		let end = -1;
		for (let i = start; i < text.length; i++) {
			totalSteps++;
			if (totalSteps > maxTotalSteps) return null;
			const ch = text[i];
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === "\\") {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth++;
			} else if (ch === "}") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		if (end === -1) {
			if (text.indexOf("}", start + 1) === -1) return null;
			searchFrom = start + 1;
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(text.slice(start, end + 1));
			if (isRecord(parsed)) return parsed;
		} catch {
			// Candidate block was not valid JSON; continue scanning after it.
		}
		searchFrom = end + 1;
	}
	return null;
}

export function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function digestsEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function assertSafeDirectory(dirPath: string): void {
	let existed = false;
	try {
		const stat = lstatSync(dirPath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to use symlink or non-directory path: ${dirPath}`);
		}
		existed = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (!existed) {
		mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	}
	const postStat = lstatSync(dirPath);
	if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
		throw new Error(`Refusing to use symlink or non-directory path: ${dirPath}`);
	}
}

function writeAtomicPrivateFile(filePath: string, content: string): void {
	const dir = dirname(filePath);
	const dirStat = lstatSync(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Refusing to write artifact into symlink or non-directory path: ${dir}`);
	}
	try {
		const existing = lstatSync(filePath);
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new Error(`Refusing to overwrite symlink or non-regular file: ${filePath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	const tmpPath = join(dir, `.${basename(filePath)}.${randomBytes(12).toString("hex")}.tmp`);
	const payload = Buffer.from(content, "utf8");
	const openFlags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);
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
		try {
			const postExisting = lstatSync(filePath);
			if (postExisting.isSymbolicLink() || !postExisting.isFile()) {
				throw new Error(`Refusing to overwrite symlink or non-regular file: ${filePath}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		renameSync(tmpPath, filePath);
	} catch (error) {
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
		throw error;
	}
}

function readBoundedRegularFile(filePath: string, maxBytes: number): string | null {
	let fd: number | undefined;
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
			return null;
		}
		const openFlags =
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(filePath, openFlags);
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.size > maxBytes) {
			return null;
		}
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		while (true) {
			const toRead = Math.min(scratch.length, maxBytes + 1 - total);
			const bytesRead = readSync(fd, scratch, 0, toRead, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) return null;
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} catch {
		return null;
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

export function stableFindingFingerprint(candidate: Candidate): string {
	const primary = candidate.locations[0];
	const identity = [
		candidate.ruleId.trim().toLowerCase(),
		primary?.path.trim().toLowerCase() ?? "",
		primary?.role?.trim().toLowerCase() ?? "",
		candidate.title.trim().toLowerCase().replace(/\s+/g, " "),
	].join("\0");
	return `svelka-security/v1:sha256:${sha256(identity)}`;
}

export function writeCompletedArtifacts(input: ArtifactInput): ArtifactResult {
	assertSafeDirectory(input.outputDir);
	assertSafeDirectory(join(input.outputDir, "exports"));
	const survivors = input.candidates.filter((candidate) => {
		const validation = input.validations.get(candidate.candidateId);
		const attack = input.attackPaths.get(candidate.candidateId);
		return validation?.disposition === "reportable" && attack?.decision === "report";
	});

	const findings = {
		documentType: "svelka-security.findings",
		schemaVersion: "1.0",
		scanId: input.scanId,
		findings: survivors.map((candidate) => {
			const validation = input.validations.get(candidate.candidateId)!;
			const attack = input.attackPaths.get(candidate.candidateId)!;
			const fingerprint = stableFindingFingerprint(candidate);
			return {
				findingId: `svf_${sha256(fingerprint).slice(0, 24)}`,
				occurrenceId: `occ_${sha256(`${input.scanId}\0${fingerprint}`).slice(0, 24)}`,
				ruleId: candidate.ruleId,
				identity: {
					anchor: `${candidate.ruleId}:${candidate.locations[0]?.path ?? "unknown"}`,
					instance: candidate.candidateId,
				},
				fingerprints: { algorithm: "svelka-security/v1", primary: fingerprint },
				title: candidate.title,
				summary: candidate.summary,
				severity: {
					level: attack.severity,
					rationale: attack.severityRationale,
					changeConditions: "Reassess if reachability, privileges, or repository controls change.",
				},
				confidence: { level: validation.confidence, rationale: validation.rationale },
				taxonomy: { category: candidate.category, cwe: candidate.cwe },
				locations: candidate.locations,
				codeEvidence: [{
					id: `${candidate.candidateId}-evidence`,
					label: "discovery evidence",
					...candidate.locations[0],
					code: candidate.evidence,
					explanation: candidate.summary,
				}],
				rootCause: { summary: candidate.evidence },
				remediation: candidate.remediation,
				validation,
				attackPath: attack,
				remediationTests: ["Add a regression test that exercises the attacker-controlled path."],
				preventiveControls: ["Keep the source, nearest control, and sink covered by security regression tests."],
				provenance: { source: "svelka-native-agent", model: input.model },
				extensions: { candidateId: candidate.candidateId },
			};
		}),
	};

	const unresolvedFiles = input.files.filter((path) => !input.reviewedFiles.has(path));
	const completeness: ArtifactResult["coverage"] =
		input.threatModel !== null &&
		unresolvedFiles.length === 0 &&
		input.exclusions.length === 0 &&
		input.deferred.length === 0
			? "complete"
			: "partial";
	const findingPaths = new Set(survivors.flatMap((candidate) => candidate.locations.map((location) => location.path)));
	const rejectedPaths = new Set(
		input.candidates
			.filter((candidate) => input.validations.get(candidate.candidateId)?.disposition !== "reportable")
			.flatMap((candidate) => candidate.locations.map((location) => location.path)),
	);
	const coverage = {
		documentType: "svelka-security.coverage",
		schemaVersion: "1.0",
		scanId: input.scanId,
		mode: input.mode,
		completeness,
		inventoryStrategy: input.mode === "diff" || input.mode === "working_tree" ? "diff" : "repository",
		includePaths: input.includePaths,
		excludePaths: input.exclusions.map((item) => item.path),
		surfaces: input.files.map((path) => ({
			id: `surface_${sha256(path).slice(0, 16)}`,
			label: path,
			disposition: findingPaths.has(path)
				? "reported"
				: rejectedPaths.has(path)
					? "rejected"
					: input.reviewedFiles.has(path)
						? "no_issue_found"
						: "needs_follow_up",
			receiptRefs: [],
			riskArea: "source",
			notes: input.reviewedFiles.has(path) ? "Reviewed by discovery." : "Discovery did not close this file.",
		})),
		explicitExclusions: input.exclusions.map((item) => ({ pattern: item.path, reason: item.reason })),
		deferred: [
			...input.deferred,
			...unresolvedFiles.map((path) => ({
				id: `file_${sha256(path).slice(0, 16)}`,
				reason: "The discovery phase did not return a valid closure receipt.",
				paths: [path],
			})),
		],
		openQuestions: input.openQuestions,
	};

	const findingsText = canonicalJson(findings);
	const coverageText = canonicalJson(coverage);
	writeAtomicPrivateFile(join(input.outputDir, "findings.json"), findingsText);
	writeAtomicPrivateFile(join(input.outputDir, "coverage.json"), coverageText);

	const manifest = {
		documentType: "svelka-security.scan-manifest",
		schemaVersion: "1.0",
		scan: {
			id: input.scanId,
			producer: { name: "svelka-security-native", version: "1.0.0" },
			status: "completed",
			startedAt: input.startedAt,
			completedAt: input.completedAt,
			sealedAt: input.completedAt,
			target: {
				kind: input.target.kind,
				targetId: input.target.targetId,
				displayName: input.displayName,
				...(input.target.revision ? { revision: input.target.revision } : {}),
				...(input.target.baseRevision ? { baseRevision: input.target.baseRevision } : {}),
				...(input.target.headRevision ? { headRevision: input.target.headRevision } : {}),
				snapshotDigest: input.target.snapshotDigest,
			},
			scope: {
				includePaths: input.includePaths,
				excludePaths: input.exclusions.map((item) => item.path),
				summary: `${input.files.length} files inventoried; ${input.reviewedFiles.size} closed by discovery.`,
				limitations: coverage.deferred.map((item) => item.reason),
			},
			...(input.threatModel ? { threatModel: input.threatModel } : {}),
			coverageRef: "coverage.json",
			findingsRef: "findings.json",
			artifacts: [
				{ path: "findings.json", sha256: sha256(findingsText), mediaType: "application/json" },
				{ path: "coverage.json", sha256: sha256(coverageText), mediaType: "application/json" },
			],
		},
	};
	writeAtomicPrivateFile(join(input.outputDir, "scan-manifest.json"), canonicalJson(manifest));

	const reportPath = join(input.outputDir, "report.md");
	writeAtomicPrivateFile(reportPath, renderReport(input, survivors, completeness));
	const sarifPath = join(input.outputDir, "exports", "results.sarif");
	writeAtomicPrivateFile(sarifPath, canonicalJson(renderSarif(survivors, input)));
	writeLifecycleProjection(input, survivors, completeness);
	return { findings: survivors.length, coverage: completeness, reportPath, sarifPath };
}

function renderReport(
	input: ArtifactInput,
	findings: Candidate[],
	coverage: ArtifactResult["coverage"],
): string {
	const sections = [
		"# Nakata Security Report",
		"",
		`- Scan: ${input.scanId}`,
		`- Target: ${input.displayName}`,
		`- Coverage: ${coverage}${coverage === "complete" ? "" : " (incomplete)"}`,
		`- Findings: ${findings.length}`,
		`- Estimated model cost: $${input.costUsd.toFixed(4)}`,
		"",
		"## Threat model",
		"",
		input.threatModel?.summary ?? "Threat modeling did not complete.",
		"",
	];
	if (findings.length === 0) {
		sections.push("## Findings", "", "No reportable findings survived validation and attack-path analysis.", "");
	}
	for (const [index, candidate] of findings.entries()) {
		const validation = input.validations.get(candidate.candidateId)!;
		const attack = input.attackPaths.get(candidate.candidateId)!;
		sections.push(
			`## ${index + 1}. ${candidate.title}`,
			"",
			`- Severity: ${attack.severity}`,
			`- Confidence: ${validation.confidence}`,
			`- Rule: ${candidate.ruleId}`,
			`- Location: ${candidate.locations.map((item) => `${item.path}:${item.startLine}`).join(", ")}`,
			"",
			candidate.summary,
			"",
			"### Evidence",
			"",
			candidate.evidence,
			"",
			"### Validation",
			"",
			`${validation.rationale} Counterevidence: ${validation.counterevidence}`,
			"",
			"### Attack path",
			"",
			...attack.attackPath.map((step, stepIndex) => `${stepIndex + 1}. ${step}`),
			"",
			`Severity rationale: ${attack.severityRationale}`,
			"",
			"### Remediation",
			"",
			candidate.remediation,
			"",
		);
	}
	if (coverage !== "complete") {
		sections.push(
			"## Coverage gaps",
			"",
			...input.deferred.map((item) => `- ${item.reason}${item.paths ? ` (${item.paths.join(", ")})` : ""}`),
			...input.exclusions.map((item) => `- ${item.path}: ${item.reason}`),
			"",
		);
	}
	return sections.join("\n");
}

function renderSarif(findings: Candidate[], input: ArtifactInput): Record<string, unknown> {
	return {
		version: "2.1.0",
		$schema: "https://json.schemastore.org/sarif-2.1.0.json",
		runs: [{
			tool: {
				driver: {
					name: "Nakata Security",
					version: "1.0.0",
					rules: [...new Map(findings.map((finding) => [
						finding.ruleId,
						{ id: finding.ruleId, name: finding.title, shortDescription: { text: finding.summary } },
					])).values()],
				},
			},
			results: findings.map((finding) => {
				const attack = input.attackPaths.get(finding.candidateId)!;
				return {
					ruleId: finding.ruleId,
					level: attack.severity === "critical" || attack.severity === "high"
						? "error"
						: attack.severity === "medium"
							? "warning"
							: "note",
					message: { text: finding.summary },
					locations: finding.locations.map((location) => ({
						physicalLocation: {
							artifactLocation: { uri: location.path },
							region: { startLine: location.startLine, ...(location.endLine ? { endLine: location.endLine } : {}) },
						},
					})),
					partialFingerprints: { primaryLocationLineHash: stableFindingFingerprint(finding) },
				};
			}),
		}],
	};
}

function writeLifecycleProjection(
	input: ArtifactInput,
	findings: Candidate[],
	completeness: ArtifactResult["coverage"],
): void {
	const resolvedOutputDir = resolve(input.outputDir);
	const parent = dirname(resolvedOutputDir);
	const current = new Set(findings.map(stableFindingFingerprint));
	let previous = new Set<string>();
	let comparable = false;
	try {
		const priorDirs = readdirSync(parent)
			.map((name) => join(parent, name))
			.filter((path) => resolve(path) !== resolvedOutputDir)
			.sort()
			.reverse();
		for (const prior of priorDirs) {
			try {
				const priorStat = lstatSync(prior);
				if (priorStat.isSymbolicLink() || !priorStat.isDirectory()) continue;

				const manifestText = readBoundedRegularFile(
					join(prior, "scan-manifest.json"),
					MAX_PRIOR_ARTIFACT_BYTES,
				);
				const findingsText = readBoundedRegularFile(
					join(prior, "findings.json"),
					MAX_PRIOR_ARTIFACT_BYTES,
				);
				const coverageText = readBoundedRegularFile(
					join(prior, "coverage.json"),
					MAX_PRIOR_ARTIFACT_BYTES,
				);
				if (manifestText === null || findingsText === null || coverageText === null) {
					continue;
				}

				const manifest: unknown = JSON.parse(manifestText);
				if (!isRecord(manifest) || !isRecord(manifest.scan)) continue;
				const expectedFindingsDigest = artifactDigest(manifest, "findings.json");
				const expectedCoverageDigest = artifactDigest(manifest, "coverage.json");
				if (
					expectedFindingsDigest === null ||
					expectedCoverageDigest === null ||
					!digestsEqual(expectedFindingsDigest, sha256(findingsText)) ||
					!digestsEqual(expectedCoverageDigest, sha256(coverageText))
				) {
					continue;
				}

				const coverage: unknown = JSON.parse(coverageText);
				if (!isRecord(coverage)) continue;
				const scanTarget = isRecord(manifest.scan.target) ? manifest.scan.target : null;
				const sameTarget =
					manifest.scan.status === "completed" &&
					scanTarget !== null &&
					scanTarget.targetId === input.target.targetId;
				const sameScope =
					lifecycleScope(String(coverage.mode)) === lifecycleScope(input.mode) &&
					JSON.stringify(Array.isArray(coverage.includePaths) ? coverage.includePaths : []) ===
						JSON.stringify(input.includePaths);
				if (!sameTarget || !sameScope) continue;

				const doc: unknown = JSON.parse(findingsText);
				if (!isRecord(doc)) continue;
				previous = new Set(
					Array.isArray(doc.findings)
						? doc.findings.flatMap((item: unknown) => {
							if (!isRecord(item) || !isRecord(item.fingerprints)) return [];
							return typeof item.fingerprints.primary === "string"
								? [item.fingerprints.primary]
								: [];
						})
						: [],
				);
				comparable = true;
				break;
			} catch {
				continue;
			}
		}
	} catch {
		previous = new Set();
		comparable = false;
	}
	const missing = [...previous].filter((fingerprint) => !current.has(fingerprint));
	const lifecycle = {
		scanId: input.scanId,
		comparable,
		findings: [...current].map((fingerprint) => ({
			fingerprint,
			status: previous.has(fingerprint) ? "persisting" : "new",
		})),
		resolved: completeness === "complete" && comparable ? missing : [],
		unknown: completeness === "complete" && comparable ? [] : missing,
	};
	writeAtomicPrivateFile(join(input.outputDir, "lifecycle.json"), canonicalJson(lifecycle));
}

function artifactDigest(manifest: unknown, path: string): string | null {
	if (!isRecord(manifest) || !isRecord(manifest.scan) || !Array.isArray(manifest.scan.artifacts)) {
		return null;
	}
	for (const artifact of manifest.scan.artifacts) {
		if (
			isRecord(artifact) &&
			artifact.path === path &&
			typeof artifact.sha256 === "string"
		) return artifact.sha256;
	}
	return null;
}

function lifecycleScope(mode: string): string {
	return mode === "repository" || mode === "deep_repository" ? "repository" : mode;
}

function canonicalJson(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
