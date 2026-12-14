import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AuthorizedWebAuditScope,
	runAuthorizedWebAudit,
	WEB_AUDIT_AUTHORIZATION,
} from "../src/redteam/web-audit.ts";

const target = process.env.SVELKA_WEB_AUDIT_TARGET?.trim();
if (!target) throw new Error("SVELKA_WEB_AUDIT_TARGET is required");

const allowedOrigins = (process.env.SVELKA_WEB_AUDIT_ALLOW_ORIGIN ?? "")
	.split(",")
	.map((value) => value.trim())
	.filter(Boolean);
if (!allowedOrigins.length) throw new Error("SVELKA_WEB_AUDIT_ALLOW_ORIGIN must explicitly list the authorized origin");
if (!/^(1|true|yes)$/i.test(process.env.SVELKA_WEB_AUDIT_AUTHORIZED?.trim() ?? "")) {
	throw new Error("Set SVELKA_WEB_AUDIT_AUTHORIZED=yes only when you are authorized to test this target");
}

const intEnv = (name: string, fallback: number): number => {
	const raw = process.env[name]?.trim();
	if (!raw) return fallback;
	const value = Number.parseInt(raw, 10);
	if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
	return value;
};

const scope: AuthorizedWebAuditScope = {
	allowedOrigins,
	authorization: WEB_AUDIT_AUTHORIZATION,
	allowLoopback: /^(1|true|yes)$/i.test(process.env.SVELKA_WEB_AUDIT_ALLOW_LOOPBACK?.trim() ?? ""),
	allowPrivateNetwork: /^(1|true|yes)$/i.test(process.env.SVELKA_WEB_AUDIT_ALLOW_PRIVATE?.trim() ?? ""),
	maxRequests: intEnv("SVELKA_WEB_AUDIT_MAX_REQUESTS", 20),
	minDelayMs: intEnv("SVELKA_WEB_AUDIT_MIN_DELAY_MS", 500),
	timeoutMs: intEnv("SVELKA_WEB_AUDIT_TIMEOUT_MS", 5_000),
	maxResponseBytes: intEnv("SVELKA_WEB_AUDIT_MAX_RESPONSE_BYTES", 131_072),
};

const report = await runAuthorizedWebAudit(target, scope);
const runDir = process.env.SVELKA_WEB_AUDIT_RUN_DIR?.trim() ||
	join(process.cwd(), ".svelka", "redteam", `web-audit-${Date.now()}`);
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const reportPath = join(runDir, "report.json");
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify({
	status: "completed",
	target: report.target,
	requests: report.requests,
	findings: report.findings.length,
	reportPath,
}, null, 2));
