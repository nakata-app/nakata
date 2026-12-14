import type { LocalCommand } from "../types.ts";
import { execFileSync } from "node:child_process";
import { relative } from "node:path";

// /sharp-edges — proactive security scan. Scans the codebase for dangerous API
// calls, hardcoded secrets, and banned patterns. No model call, zero cost,
// pure grep. Adapted from the Trail of Bits "sharp-edges" pattern.
//
// This command is proactive: it scans the whole codebase, not just changed files.

interface SharpEdge {
	ruleId: string;
	severity: "BLOCKER" | "CRITICAL" | "WARNING";
	message: string;
	file: string;
	line: number;
	match: string;
}

const PATTERNS: Array<{
	ruleId: string;
	regex: string;
	severity: SharpEdge["severity"];
	message: string;
}> = [
	// Code execution
	{
		ruleId: "EVAL",
		regex: "\\beval\\s*\\(",
		severity: "BLOCKER",
		message: "eval() call, arbitrary code execution",
	},
	{
		ruleId: "EXEC",
		regex: "\\bexec\\s*\\(",
		severity: "BLOCKER",
		message: "exec() call, arbitrary code execution",
	},
	{
		ruleId: "FUNCTION_CTOR",
		regex: "new Function\\s*\\(",
		severity: "CRITICAL",
		message: "Function() constructor, code execution from string",
	},
	// Shell injection
	{
		ruleId: "SHELL_TRUE",
		regex: "shell\\s*=\\s*(?:True|true)",
		severity: "BLOCKER",
		message: "shell=True subprocess call, command injection risk",
	},
	{
		ruleId: "EXEC_SYNC_UNSANITIZED",
		regex: "exec(?:Sync|File)?\\s*\\([^)]*\\$",
		severity: "CRITICAL",
		message: "exec with template literal, potential command injection",
	},
	// XSS
	{
		ruleId: "INNERHTML",
		regex: "\\.innerHTML\\s*=",
		severity: "CRITICAL",
		message: "innerHTML assignment, XSS risk",
	},
	{
		ruleId: "DANGEROUSLY_SET",
		regex: "dangerouslySetInnerHTML",
		severity: "CRITICAL",
		message: "dangerouslySetInnerHTML, XSS risk",
	},
	// Secrets
	{
		ruleId: "AWS_KEY",
		regex: "AKIA[0-9A-Z]{16}",
		severity: "BLOCKER",
		message: "AWS access key leaked",
	},
	{
		ruleId: "GITHUB_TOKEN",
		regex: "gh[pousr]_[A-Za-z0-9_]{36,}",
		severity: "BLOCKER",
		message: "GitHub token leaked",
	},
	{
		ruleId: "OPENAI_KEY",
		regex: "sk-(?:proj-)?[A-Za-z0-9]{32,}",
		severity: "BLOCKER",
		message: "OpenAI API key leaked",
	},
	{
		ruleId: "PRIVATE_KEY",
		regex: "-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----",
		severity: "BLOCKER",
		message: "Private key in source",
	},
	{
		ruleId: "HARDCODED_PASSWORD",
		regex: "(?:password|passwd|pwd|secret)\\s*[:=]\\s*[\"'][^\"'\\s]{6,}[\"']",
		severity: "CRITICAL",
		message: "Hardcoded password or secret",
	},
	{
		ruleId: "DB_CONN_STRING",
		regex: "(?:mongodb|postgres|mysql|redis)://[^:]+:[^@]+@",
		severity: "BLOCKER",
		message: "Database connection string with credentials",
	},
	// Path traversal
	{
		ruleId: "PATH_JOIN_USER",
		regex: "join\\s*\\([^)]*req\\.",
		severity: "WARNING",
		message: "path.join with user input, potential path traversal",
	},
	// SSRF
	{
		ruleId: "FETCH_USER_URL",
		regex: "fetch\\s*\\([^)]*req\\.",
		severity: "WARNING",
		message: "fetch with user-controlled URL, SSRF risk",
	},
	// Crypto
	{
		ruleId: "MATH_RANDOM_TOKEN",
		regex: "Math\\.random\\s*\\(\\)",
		severity: "WARNING",
		message: "Math.random() used, not cryptographically secure",
	},
	{
		ruleId: "HTTP_URL",
		regex: "http://(?!localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)",
		severity: "WARNING",
		message: "HTTP URL in production code, use HTTPS",
	},
];

const SKIP_DIRS = [
	"node_modules",
	".git",
	"dist",
	"build",
	".svelka",
	"coverage",
	".next",
	".cache",
];

const FILE_EXTS = [
	".ts",
	".tsx",
	".js",
	".jsx",
	".py",
	".go",
	".rs",
	".rb",
	".php",
	".sh",
	".env",
	".yaml",
	".yml",
	".json",
	".toml",
	".config",
];

function scanFile(content: string, filePath: string, cwd: string): SharpEdge[] {
	const edges: SharpEdge[] = [];
	const lines = content.split("\n");
	for (const p of PATTERNS) {
		const re = new RegExp(p.regex, "i");
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			// Skip comment lines
			const trimmed = line.trim();
			if (
				trimmed.startsWith("//") ||
				trimmed.startsWith("#") ||
				trimmed.startsWith("/*")
			)
				continue;
			const match = re.exec(line);
			if (match) {
				edges.push({
					ruleId: p.ruleId,
					severity: p.severity,
					message: p.message,
					file: relative(cwd, filePath) || filePath,
					line: i + 1,
					match: trimmed.slice(0, 100),
				});
			}
		}
	}
	return edges;
}

function listFiles(cwd: string): string[] {
	try {
		const result = execFileSync("find", [
			cwd,
			"-type",
			"f",
			...SKIP_DIRS.flatMap((d) => ["-not", "-path", `*/${d}/*`]),
		]).toString();
		return result
			.trim()
			.split("\n")
			.filter((f) => FILE_EXTS.some((ext) => f.endsWith(ext)));
	} catch {
		return [];
	}
}

function severityRank(s: SharpEdge["severity"]): number {
	return s === "BLOCKER" ? 0 : s === "CRITICAL" ? 1 : 2;
}

export const sharpEdgesCommand: LocalCommand = {
	type: "local",
	name: "sharp-edges",
	description:
		"Proactive security scan: find dangerous APIs, hardcoded secrets, and banned patterns in the codebase.",
	async execute(_input, ctx) {
		const files = listFiles(ctx.cwd);
		if (files.length === 0) {
			return { content: "No scannable files found in this directory." };
		}

		const allEdges: SharpEdge[] = [];
		const { readFileSync } = await import("node:fs");
		for (const f of files) {
			try {
				const content = readFileSync(f, "utf8");
				allEdges.push(...scanFile(content, f, ctx.cwd));
			} catch {
				/* skip unreadable */
			}
		}

		if (allEdges.length === 0) {
			return {
				content: [
					`Sharp edges scan: ${files.length} files scanned`,
					"",
					"  ✓ No dangerous patterns found",
					"",
					"  Scanned for: eval, exec, innerHTML, secrets, AWS keys,",
					"  GitHub tokens, private keys, hardcoded passwords, SSRF, path traversal,",
					"  Math.random, HTTP URLs",
				].join("\n"),
			};
		}

		// Sort by severity
		allEdges.sort(
			(a, b) =>
				severityRank(a.severity) - severityRank(b.severity) ||
				a.file.localeCompare(b.file) ||
				a.line - b.line,
		);

		// Group by severity
		const blockers = allEdges.filter((e) => e.severity === "BLOCKER");
		const criticals = allEdges.filter((e) => e.severity === "CRITICAL");
		const warnings = allEdges.filter((e) => e.severity === "WARNING");

		const lines: string[] = [
			`Sharp edges scan: ${files.length} files, ${allEdges.length} findings`,
			"",
		];

		if (blockers.length > 0) {
			lines.push(`✗ BLOCKER (${blockers.length})`);
			for (const e of blockers) {
				lines.push(`  ${e.file}:${e.line}  ${e.ruleId}  ${e.message}`);
				lines.push(`    ${e.match}`);
			}
			lines.push("");
		}

		if (criticals.length > 0) {
			lines.push(`⚠ CRITICAL (${criticals.length})`);
			for (const e of criticals) {
				lines.push(`  ${e.file}:${e.line}  ${e.ruleId}  ${e.message}`);
				lines.push(`    ${e.match}`);
			}
			lines.push("");
		}

		if (warnings.length > 0) {
			lines.push(`● WARNING (${warnings.length})`);
			for (const e of warnings) {
				lines.push(`  ${e.file}:${e.line}  ${e.ruleId}  ${e.message}`);
			}
			lines.push("");
		}

		// Summary
		lines.push("Summary:");
		lines.push(
			`  ${blockers.length} blocker, ${criticals.length} critical, ${warnings.length} warning`,
		);
		if (blockers.length > 0) {
			lines.push("  Verdict: BLOCKED (fix blockers before shipping)");
		} else if (criticals.length > 0) {
			lines.push("  Verdict: REVIEW (fix criticals before release)");
		} else {
			lines.push("  Verdict: OK (warnings are hardening opportunities)");
		}

		return { content: lines.join("\n") };
	},
};
