import type { LocalCommand } from "../types.ts";
import { readAuditLog, verifyAuditLog } from "../../tools/audit-log.ts";

function fmtTs(ts: string): string {
	return ts.replace("T", " ").slice(0, 23);
}

/** Clip an input/result string for the compact table view. */
function clip(s: string, n: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat || "(empty)";
}

/**
 * /audit — show the redacted tool-call trail for this session (and any prior
 * session via /audit <id>). Every tool call is appended to
 * <cwd>/.svelka/audit/<sessionId>.jsonl by the entrypoint; secrets are already
 * redacted on the way in, so nothing sensitive reaches this view.
 */
export const auditCommand: LocalCommand = {
	type: "local",
	name: "audit",
	description:
		"Show the redacted tool-call audit trail (timestamp, tool, error, duration, input/result).",
	async execute(input, ctx) {
		const help =
			input.args.includes("--help") || input.args.includes("-h");
		if (help) {
			return {
				content: [
					"Usage: /audit [sessionId] [--tail n]",
					"  (no args)   Show this session's audit trail (last 200 calls).",
					"  sessionId   Show a specific session's trail (first 8 chars ok).",
					"  --tail n    Show the last n entries instead of 200.",
					"",
					"Every tool call is logged with redacted input/result; secrets are",
					"masked before anything touches disk.",
				].join("\n"),
			};
		}

		let sessionId = ctx.sessionId;
		let limit = 200;
		const tailIdx = input.args.indexOf("--tail");
		if (tailIdx !== -1 && input.args[tailIdx + 1]) {
			const n = Number(input.args[tailIdx + 1]);
			if (Number.isFinite(n) && n > 0) limit = Math.min(Math.floor(n), 2000);
		}
		const positional = input.args.filter(
			(a) => !a.startsWith("--") && !/^\d+$/.test(a),
		);
		if (positional.length > 0 && !ctx.sessionId) {
			sessionId = positional[0]!;
		} else if (positional.length > 0 && ctx.sessionId) {
			// Allow overriding only via the leading positional when a session is live.
			// The first non-flag arg is the target id.
			sessionId = positional[0]!;
		}

		const entries = readAuditLog(ctx.cwd, sessionId!, limit);
		if (entries.length === 0) {
			return {
				content: `No audit entries for session ${sessionId?.slice(0, 8)}.`,
			};
		}

		// Tamper-evidence summary over the WHOLE file (not just the shown tail).
		const verify = verifyAuditLog(ctx.cwd, sessionId!);
		const chainLine = verify.ok
			? `hash chain: OK (${verify.chained}/${verify.total} entries signed)`
			: `hash chain: BROKEN at file line ${verify.brokenAt} (${verify.chained}/${verify.total} entries signed)`;

		const lines: string[] = [
			`Audit trail — ${entries.length} call(s) (redacted), session ${sessionId?.slice(0, 8)}:`,
			chainLine,
			"  time                 tool        err   ms  input",
		];
		for (const e of entries) {
			const errMark = e.error ? " ERR" : "    ";
			lines.push(
				`  ${fmtTs(e.ts)}  ${e.tool.padEnd(10)} ${errMark} ${String(e.ms).padStart(4)}  ${clip(e.input, 90)}`,
			);
		}
		return { content: lines.join("\n") };
	},
};
