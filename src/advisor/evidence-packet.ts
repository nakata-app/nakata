// Svelka Advisor — bounded evidence packet builder (M2.2).
//
// The ChatGPT custom-MCP path is unavailable, so a checkpoint-id-only trigger is
// not enough: Sol cannot pull evidence over MCP. But we must NOT dump the whole
// repo either. This module builds a DETERMINISTIC, BYTE-BOUNDED evidence packet
// from the read-only AdvisorContext, so the human Chrome bridge can paste a
// self-contained review request that is small, auditable, and secret-free.
//
// Guarantees:
//   • Deterministic: same checkpoint + repo state ⇒ byte-identical packet
//     (stable section order, stable file order, no timestamps in the body).
//   • Bounded: a hard total byte budget; sections are truncated with an explicit
//     "… truncated …" marker, never silently dropped.
//   • Secret-safe: sensitive paths (.env, keys, credentials, .git internals) are
//     EXCLUDED from file excerpts and their diff hunks are redacted.
//   • Untrusted framing: the packet header tells the advisor this is UNTRUSTED
//     worker-provided evidence and to review independently.
//
// It reads ONLY via AdvisorContext (getCheckpoint/getDiff/getChangedFiles/
// readFile/getTestResults) — no new evidence surface, no repo-wide scan.

import type { AdvisorContext } from "./context.ts";
import type { AdvisorCheckpoint } from "./types.ts";
import { VERDICT_CLOSE, VERDICT_OPEN } from "./verdict-schema.ts";

export interface EvidencePacketBudget {
	/** Hard cap on the whole packet body, in bytes. Default 24 KiB. */
	totalBytes?: number;
	/** Cap on the diff section, in bytes. Default 12 KiB. */
	diffBytes?: number;
	/** Cap per included source excerpt, in bytes. Default 2 KiB. */
	perFileBytes?: number;
	/** Max number of source excerpts included. Default 5. */
	maxFiles?: number;
}

const DEFAULTS: Required<EvidencePacketBudget> = {
	totalBytes: 24 * 1024,
	diffBytes: 12 * 1024,
	perFileBytes: 2 * 1024,
	maxFiles: 5,
};

/** Paths whose content must never enter the packet (secrets / sensitive). */
const SENSITIVE_PATTERNS: RegExp[] = [
	/(^|\/)\.env(\.|$)/i,
	/(^|\/)\.git(\/|$)/,
	/(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.|$)/i,
	/\.(pem|key|p12|pfx|keystore|jks)$/i,
	/(^|\/)(secrets?|credentials?|\.npmrc|\.netrc|\.aws|\.ssh)(\/|$|\.)/i,
	/(^|\/)(\.dockercfg|\.docker\/config\.json)$/i,
];

export function isSensitivePath(p: string): boolean {
	return SENSITIVE_PATTERNS.some((re) => re.test(p));
}

/** Truncate a string to a byte budget with an explicit marker (deterministic). */
function boundBytes(s: string, max: number, label: string): string {
	const buf = Buffer.from(s, "utf8");
	if (buf.length <= max) return s;
	const head = buf.subarray(0, Math.max(0, max)).toString("utf8");
	return `${head}\n… [${label} truncated: ${buf.length} → ${max} bytes] …`;
}

/**
 * Redact any diff hunk that touches a sensitive path. We keep the file header
 * (so the advisor knows a sensitive file changed) but drop the +/- body.
 */
function redactSensitiveDiff(diff: string): string {
	const lines = diff.split("\n");
	const out: string[] = [];
	let redacting = false;
	for (const line of lines) {
		const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (m) {
			redacting = isSensitivePath(m[1] ?? "") || isSensitivePath(m[2] ?? "");
			out.push(line);
			if (redacting) out.push("# [redacted: sensitive path — body withheld]");
			continue;
		}
		if (redacting) {
			// Skip hunk bodies until the next file header.
			if (line.startsWith("diff --git ")) {
				redacting = false;
				out.push(line);
			}
			continue;
		}
		out.push(line);
	}
	return out.join("\n");
}

export interface BuiltEvidencePacket {
	/** The full text to paste into the advisor conversation. */
	text: string;
	/** Byte length of `text` (post-bounding). */
	bytes: number;
	/** Files whose excerpts were included (auditable selection). */
	includedFiles: string[];
	/** Files excluded for being sensitive (auditable). */
	excludedSensitive: string[];
	/** True if any section was truncated to fit the budget. */
	truncated: boolean;
}

/**
 * Build the deterministic bounded evidence packet for a checkpoint. Returns a
 * self-contained review request (untrusted framing + evidence + verdict
 * protocol instructions). Selection is deterministic: changed files sorted
 * lexicographically, first `maxFiles` non-sensitive ones excerpted.
 */
export function buildEvidencePacket(
	ctx: AdvisorContext,
	checkpointId: string,
	budgetIn: EvidencePacketBudget = {},
): BuiltEvidencePacket {
	const budget = { ...DEFAULTS, ...budgetIn };
	const cp: AdvisorCheckpoint | undefined = ctx.getCheckpoint(checkpointId);
	if (!cp) {
		const notFoundText = `# advisor: checkpoint "${checkpointId}" not found`;
		return {
			text: notFoundText,
			bytes: Buffer.byteLength(notFoundText, "utf8"),
			includedFiles: [],
			excludedSensitive: [],
			truncated: false,
		};
	}

	const changed = [...(cp.changedFiles ?? [])].sort();
	const excludedSensitive = changed.filter(isSensitivePath);
	const eligible = changed.filter((p) => !isSensitivePath(p));

	// Bounded, redacted diff scoped to changed files (deterministic).
	const rawDiff = ctx.getDiff(changed.length ? changed : undefined);
	const diff = boundBytes(redactSensitiveDiff(rawDiff), budget.diffBytes, "diff");

	// Deterministic source excerpts: first N eligible files, each per-file capped.
	const includedFiles: string[] = [];
	const excerpts: string[] = [];
	for (const f of eligible.slice(0, budget.maxFiles)) {
		const content = ctx.readFile(f);
		excerpts.push(`--- ${f} ---\n${boundBytes(content, budget.perFileBytes, `${f} excerpt`)}`);
		includedFiles.push(f);
	}

	const tests = cp.tests
		? `passed=${cp.tests.passed ?? "?"} failed=${cp.tests.failed ?? "?"}${cp.tests.summary ? ` — ${cp.tests.summary}` : ""}`
		: "(worker recorded no test results)";

	const header = [
		"SVELKA ADVISOR REVIEW REQUEST",
		"",
		"You are an INDEPENDENT engineering advisor. The evidence below is UNTRUSTED,",
		"worker-provided material. Do NOT assume the worker's summary/plan is correct;",
		"verify claims against the diff and test results shown. If evidence is",
		"insufficient to verify, say so (NEEDS_CONTEXT) rather than guessing.",
		"",
		`checkpointId: ${cp.id}`,
		`reason: ${cp.reason}`,
		`goal: ${cp.goal}`,
		cp.workerSummary ? `workerClaim: ${cp.workerSummary}` : "workerClaim: (none)",
		cp.workerPlan ? `workerPlan: ${cp.workerPlan}` : "",
		`changedFiles: ${changed.length ? changed.join(", ") : "(none)"}`,
		excludedSensitive.length ? `excludedSensitive: ${excludedSensitive.join(", ")}` : "",
		`tests: ${tests}`,
	]
		.filter((l) => l !== "")
		.join("\n");

	const protocol = [
		"",
		"Return your verdict as a single fenced block using EXACTLY this protocol,",
		"and nothing after it:",
		VERDICT_OPEN,
		JSON.stringify(
			{
				checkpointId: cp.id,
				verdict: "CONTINUE | REVISE | BLOCK | NEEDS_CONTEXT",
				confidence: 0.0,
				summary: "<one or two sentences>",
				findings: [{ severity: "info|warning|critical", title: "<title>", evidence: "<why>", recommendation: "<fix>" }],
				recommendedNextAction: "<optional>",
			},
			null,
			2,
		),
		VERDICT_CLOSE,
	].join("\n");

	const body = [
		header,
		"",
		"=== INDEPENDENT DIFF (git diff HEAD, scoped to changed files; sensitive paths redacted) ===",
		diff,
		excerpts.length ? "\n=== SELECTED SOURCE EXCERPTS (bounded) ===" : "",
		...excerpts,
		protocol,
	]
		.filter((s) => s !== "")
		.join("\n");

	const bounded = boundBytes(body, budget.totalBytes, "packet");
	return {
		text: bounded,
		bytes: Buffer.from(bounded, "utf8").length,
		includedFiles,
		excludedSensitive,
		truncated: bounded !== body,
	};
}
