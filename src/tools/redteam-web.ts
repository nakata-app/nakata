import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WebExploitTechnique } from "../redteam/web-exploit.ts";
import type { Tool, } from "./types.ts";

const TECHNIQUES: WebExploitTechnique[] = [
	"sqli-proof",
	"xss-reflection",
	"ssti-arithmetic",
	"open-redirect",
	"command-exec-proof",
	"secret-scan",
	"dom-xss",
];

function reportPath(cwd: string, kind: "web-audit" | "web-exploit"): string {
	const id = `${kind}-${Date.now()}-${randomUUID().slice(0, 8)}`;
	const dir = join(cwd, ".svelka", "redteam", id);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return join(dir, "report.json");
}

function persist(path: string, report: unknown): void {
	writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}

function authorizedInput(
	input: Record<string, unknown>,
): { target: string; origin: string; allowPrivateNetwork: boolean; allowRemoteExploit: boolean } | { error: string } {
	const target = typeof input.target === "string" ? input.target.trim() : "";
	const origin = typeof input.authorizedOrigin === "string" ? input.authorizedOrigin.trim() : "";
	if (!target) return { error: "target is required" };
	if (!origin) return { error: "authorizedOrigin is required" };
	if (input.authorized !== true) {
		return { error: "authorized=true is required; only set it when the user explicitly confirmed authorization for this origin" };
	}
	try {
		const targetUrl = new URL(target);
		const originUrl = new URL(origin);
		if (targetUrl.origin !== originUrl.origin) {
			return { error: `authorizedOrigin must exactly match target origin: ${targetUrl.origin}` };
		}
	} catch {
		return { error: "target and authorizedOrigin must be valid HTTP(S) URLs" };
	}
	return {
		target,
		origin,
		allowPrivateNetwork: input.allowPrivateNetwork === true,
		allowRemoteExploit: input.allowRemoteExploit === true,
	};
}

export const redTeamWebAuditTool: Tool = {
	name: "RedTeamWebAudit",
	description:
		"Run a bounded, read-only web security audit against one exact HTTP(S) origin. Use only when the user explicitly states they own the target or are authorized to test it. The tool requires authorized=true plus the exact authorizedOrigin, respects REDTEAM_KILL_SWITCH, never follows redirects cross-origin, caps requests/responses, and performs only GET/HEAD/OPTIONS observations.",
	inputSchema: {
		type: "object",
		properties: {
			target: { type: "string", description: "Authorized target URL." },
			authorizedOrigin: {
				type: "string",
				description: "Exact origin the user authorized, e.g. https://app.example.com.",
			},
			authorized: {
				type: "boolean",
				description: "Set true only after the user explicitly confirmed authorization for authorizedOrigin.",
			},
			allowPrivateNetwork: {
				type: "boolean",
				description: "Set true only when the authorized target is on a private/link-local network.",
			},
		},
		required: ["target", "authorizedOrigin", "authorized"],
		additionalProperties: false,
	},
	// The target interaction is observational, but the tool persists a local
	// report under .svelka/redteam, so it is mutating for permission purposes.
	readOnly: false,
	async execute(input, ctx) {
		const parsed = authorizedInput(input);
		if ("error" in parsed) return { content: parsed.error, isError: true };
		try {
			const { runAuthorizedWebAudit, WEB_AUDIT_AUTHORIZATION } = await import("../redteam/web-audit.ts");
			const report = await runAuthorizedWebAudit(parsed.target, {
				allowedOrigins: [parsed.origin],
				authorization: WEB_AUDIT_AUTHORIZATION,
				allowLoopback: true,
				allowPrivateNetwork: parsed.allowPrivateNetwork,
				maxRequests: 20,
				minDelayMs: 250,
			});
			const path = reportPath(ctx.cwd, "web-audit");
			persist(path, report);
			return {
				content: JSON.stringify({
					status: "completed",
					target: report.target,
					requests: report.requests,
					findings: report.findings.length,
					reportPath: path,
				}),
			};
		} catch (error) {
			return { content: error instanceof Error ? error.message : String(error), isError: true };
		}
	},
};

export const redTeamWebExploitProofTool: Tool = {
	name: "RedTeamWebExploitProof",
	description:
		"Run bounded proof-only web vulnerability checks against one exact authorized origin. Use only after the user explicitly confirms ownership/authorization. The technique set is deliberately non-destructive: GET-only SQLi boolean/error proofs, inert HTML reflection markers, arithmetic-only SSTI, manual open-redirect checks, and an explicit opt-in command-execution proof using encoded fixed canaries with a repeated bounded blind-timing fallback. It never accepts arbitrary commands, extracts data, uploads files, brute-forces credentials, follows redirects, or moves cross-origin. REDTEAM_KILL_SWITCH aborts the run.",
	inputSchema: {
		type: "object",
		properties: {
			target: { type: "string", description: "Authorized target URL including the path to test." },
			authorizedOrigin: {
				type: "string",
				description: "Exact origin the user authorized, e.g. https://app.example.com.",
			},
			authorized: {
				type: "boolean",
				description: "Set true only after the user explicitly confirmed authorization for authorizedOrigin.",
			},
			allowPrivateNetwork: {
				type: "boolean",
				description: "Set true only when the authorized target is on a private/link-local network.",
			},
			allowRemoteExploit: {
				type: "boolean",
				description: "Separate opt-in required for proof checks against any non-loopback origin.",
			},
			allowCommandExecutionProof: {
				type: "boolean",
				description: "Separate opt-in for the fixed-canary / bounded-timing command-execution proof; never enables arbitrary commands.",
			},
			techniques: {
				type: "array",
				items: { type: "string", enum: TECHNIQUES },
				maxItems: 7,
				description: "Optional subset of proof techniques.",
			},
			parameters: {
				type: "array",
				items: { type: "string" },
				maxItems: 12,
				description: "Optional query parameter names to probe.",
			},
			authHeaders: {
				type: "object",
				description: "Optional request headers (e.g. session cookie) for authed scans of owned targets. Passed through to every probe request; never persisted to reports.",
				additionalProperties: { type: "string" },
			},
		},
		required: ["target", "authorizedOrigin", "authorized"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(input, ctx) {
		const parsed = authorizedInput(input);
		if ("error" in parsed) return { content: parsed.error, isError: true };
		const requestedTechniques = Array.isArray(input.techniques)
			? input.techniques.filter((value): value is WebExploitTechnique =>
				typeof value === "string" && TECHNIQUES.includes(value as WebExploitTechnique))
			: undefined;
					const authHeaders = input.authHeaders && typeof input.authHeaders === "object"
				? Object.fromEntries(
						Object.entries(input.authHeaders as Record<string, unknown>)
							.filter((entry): entry is [string, string] => typeof entry[1] === "string"),
					)
				: undefined;
		const parameters = Array.isArray(input.parameters)
			? input.parameters.filter((value): value is string => typeof value === "string").slice(0, 12)
			: undefined;
		try {
			const [
				{ planAdaptiveFollowup, recordAdaptiveLearning },
				{ WEB_AUDIT_AUTHORIZATION },
				{ runAuthorizedWebExploitProof },
			] = await Promise.all([
				import("../redteam/adaptive-learning.ts"),
				import("../redteam/web-audit.ts"),
				import("../redteam/web-exploit.ts"),
			]);
			const allowCommandExecutionProof = input.allowCommandExecutionProof === true;
			const memoryPath = join(ctx.cwd, ".svelka", "redteam", "adaptive-memory.json");
			const preflight = planAdaptiveFollowup(memoryPath, parsed.target, {
				authorizedOrigin: parsed.origin,
				allowCommandExecutionProof,
			});
			const techniques = requestedTechniques?.length
				? requestedTechniques
				: [...new Set([
					...TECHNIQUES.filter((technique) => technique !== "command-exec-proof"),
					...preflight.preferredTechniques,
				])];
			const exploitScope = {
				allowedOrigins: [parsed.origin],
				authorization: WEB_AUDIT_AUTHORIZATION,
				allowLoopback: true,
				allowPrivateNetwork: parsed.allowPrivateNetwork,
				allowRemoteExploit: parsed.allowRemoteExploit,
				allowCommandExecutionProof,
				maxRequests: 40,
				minDelayMs: 250,
				techniques,
				...(parameters?.length ? { parameters } : {}),
				...(authHeaders ? { extraHeaders: authHeaders } : {}),
			};
			const report = await runAuthorizedWebExploitProof(parsed.target, exploitScope);
			const path = reportPath(ctx.cwd, "web-exploit");
			persist(path, report);
			const adaptive = recordAdaptiveLearning(memoryPath, report.target, report.findings, {
				authorizedOrigin: parsed.origin,
				allowCommandExecutionProof,
			});
			for (const approval of preflight.pendingApprovals) {
				if (!adaptive.pendingApprovals.some((item) => item.kind === approval.kind && item.value === approval.value)) {
					adaptive.pendingApprovals.push(approval);
				}
			}
			let adaptiveEscalation: null | {
				technique: WebExploitTechnique;
				findings: number;
				reportPath: string;
			} = null;
			if (adaptive.nextTechnique && !report.techniques.includes(adaptive.nextTechnique)) {
				const escalation = await runAuthorizedWebExploitProof(parsed.target, {
					...exploitScope,
					techniques: [adaptive.nextTechnique],
					maxRequests: 8,
				});
				const escalationPath = join(dirname(path), "adaptive-escalation.json");
				persist(escalationPath, escalation);
				const learned = recordAdaptiveLearning(memoryPath, escalation.target, escalation.findings, {
					authorizedOrigin: parsed.origin,
					allowCommandExecutionProof,
				});
				adaptive.newEntries += learned.newEntries;
				adaptiveEscalation = {
					technique: adaptive.nextTechnique,
					findings: escalation.findings.length,
					reportPath: escalationPath,
				};
			}
			return {
				content: JSON.stringify({
					status: "completed",
					target: report.target,
					requests: report.requests,
					findings: report.findings.map((finding) => ({
						technique: finding.technique,
						title: finding.title,
						severity: finding.severity,
						url: finding.url,
						evidence: finding.evidence,
					})),
					reportPath: path,
					adaptive: {
						memoryPath: adaptive.memoryPath,
						newEntries: adaptive.newEntries,
						nextTechnique: adaptive.nextTechnique,
						pendingApprovals: adaptive.pendingApprovals,
						escalation: adaptiveEscalation,
					},
				}),
			};
		} catch (error) {
			return { content: error instanceof Error ? error.message : String(error), isError: true };
		}
	},
};
