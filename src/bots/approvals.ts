// Approval queue for bot runs. A run that hits an `ask` tool or an outward
// action writes `<id>.json` (pending) and waits; the owner decides from the
// desktop or `nakata bot approve|deny <id>`, which creates `<id>.decision`
// exclusively (first decision wins). The waiting run owns `<id>.json` and
// stamps the final status, so the two writers never touch the same file.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface Approval {
	id: string;
	bot: string;
	runId: string;
	tool: string;
	/** One line a person can judge at a glance ("git push origin main"). */
	summary: string;
	/** Redacted, truncated tool input. */
	input: string;
	why: string;
	status: ApprovalStatus;
	createdAt: string;
	expiresAt: string;
	decidedAt?: string;
	decidedBy?: string;
	note?: string;
}

interface Decision {
	decision: "approve" | "deny";
	by: string;
	at: string;
	note?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{6,80}$/;

export function approvalId(runId: string, seq: number): string {
	return `${runId}-a${seq}`;
}

function writeAtomic(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, path);
}

export function callSummary(tool: string, input: unknown): string {
	const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const pick = (key: string) => (typeof o[key] === "string" ? (o[key] as string) : "");
	const text = pick("command") || pick("file_path") || pick("url") || pick("to") || pick("query") || JSON.stringify(o);
	return redactSecrets(`${tool}: ${text}`).text.replace(/\s+/g, " ").slice(0, 240);
}

export function readApproval(dir: string, id: string): Approval | null {
	if (!ID_RE.test(id)) return null;
	try {
		return JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Approval;
	} catch {
		return null;
	}
}

function readDecision(dir: string, id: string): Decision | null {
	try {
		return JSON.parse(readFileSync(join(dir, `${id}.decision`), "utf8")) as Decision;
	} catch {
		return null;
	}
}

export function listApprovals(dir: string, filter: { status?: ApprovalStatus; bot?: string; runId?: string } = {}): Approval[] {
	if (!existsSync(dir)) return [];
	const out: Approval[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".json")) continue;
		const a = readApproval(dir, file.slice(0, -5));
		if (!a) continue;
		// A decision the waiting run has not consumed yet already settles it.
		if (a.status === "pending") {
			const d = readDecision(dir, a.id);
			if (d) Object.assign(a, { status: d.decision === "approve" ? "approved" : "denied", decidedAt: d.at, decidedBy: d.by });
			else if (Date.parse(a.expiresAt) < Date.now()) a.status = "expired";
		}
		if (filter.status && a.status !== filter.status) continue;
		if (filter.bot && a.bot !== filter.bot) continue;
		if (filter.runId && a.runId !== filter.runId) continue;
		out.push(a);
	}
	return out.sort((x, y) => y.createdAt.localeCompare(x.createdAt));
}

/** Record the owner's decision. False when it was already decided or is unknown. */
export function decideApproval(dir: string, id: string, decision: "approve" | "deny", by = "owner", note?: string): boolean {
	const a = readApproval(dir, id);
	if (!a || a.status !== "pending") return false;
	try {
		writeFileSync(join(dir, `${id}.decision`), `${JSON.stringify({ decision, by, at: new Date().toISOString(), note })}\n`, { flag: "wx", mode: 0o600 });
		return true;
	} catch {
		return false; // someone decided first
	}
}

export interface ApprovalAskerOptions {
	dir: string;
	bot: string;
	runId: string;
	timeoutMs: number;
	signal?: AbortSignal;
	pollMs?: number;
	/** Called once per new pending approval (desktop notification, WhatsApp). */
	onPending?: (approval: Approval) => void;
}

const FILE_WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Why the engine asked when it gave no reason of its own. */
export function defaultWhy(call: { name: string; input: unknown }, cwd = process.cwd()): string {
	const o = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
	const path = typeof o.file_path === "string" ? o.file_path : typeof o.notebook_path === "string" ? o.notebook_path : "";
	if (FILE_WRITERS.has(call.name) && path && !resolve(cwd, path).startsWith(`${resolve(cwd)}/`)) return "writes outside the bot's working folder";
	return `${call.name} needs the owner's approval`;
}

/** The headless `onAsk` for a bot run: queue the call and wait for its owner. */
export function createApprovalAsker(opts: ApprovalAskerOptions) {
	let seq = 0;
	return async (call: { name: string; input: unknown }, why?: string): Promise<"allow" | "deny"> => {
		mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
		const now = Date.now();
		const approval: Approval = {
			id: approvalId(opts.runId, ++seq),
			bot: opts.bot,
			runId: opts.runId,
			tool: call.name,
			summary: callSummary(call.name, call.input),
			input: redactSecrets(JSON.stringify(call.input ?? {})).text.slice(0, 4000),
			why: why ?? defaultWhy(call),
			status: "pending",
			createdAt: new Date(now).toISOString(),
			expiresAt: new Date(now + opts.timeoutMs).toISOString(),
		};
		const path = join(opts.dir, `${approval.id}.json`);
		writeAtomic(path, `${JSON.stringify(approval, null, 2)}\n`);
		try {
			opts.onPending?.(approval);
		} catch {
			/* a failed notification never blocks the queue */
		}
		const settle = (status: ApprovalStatus, extra: Partial<Approval> = {}): "allow" | "deny" => {
			writeAtomic(path, `${JSON.stringify({ ...approval, ...extra, status }, null, 2)}\n`);
			return status === "approved" ? "allow" : "deny";
		};
		const pollMs = opts.pollMs ?? 500;
		while (true) {
			const d = readDecision(opts.dir, approval.id);
			if (d) return settle(d.decision === "approve" ? "approved" : "denied", { decidedAt: d.at, decidedBy: d.by, note: d.note });
			if (opts.signal?.aborted) return settle("cancelled");
			if (Date.now() >= now + opts.timeoutMs) return settle("expired");
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	};
}

/** "onay <id>" / "ret <id>" (or approve / deny) typed in a chat, e.g. a WhatsApp reply. */
export function approvalCommand(text: string): { id: string; decision: "approve" | "deny"; note?: string } | null {
	const m = text.trim().match(/^(onay|onayla|approve|ret|reddet|deny)\s+(\d{8}-\d{6}-[a-z0-9]{4}-a\d+)(?:\s+([\s\S]+))?$/i);
	if (!m) return null;
	const decision = /^(onay|onayla|approve)$/i.test(m[1]!) ? "approve" : "deny";
	return { id: m[2]!, decision, note: m[3]?.trim() || undefined };
}

/** Forget settled approvals older than `maxAgeDays` (pending ones always stay). */
export function pruneApprovals(dir: string, maxAgeDays = 30, now = Date.now()): number {
	let removed = 0;
	for (const a of listApprovals(dir)) {
		if (a.status === "pending" || now - Date.parse(a.createdAt) < maxAgeDays * 86_400_000) continue;
		rmSync(join(dir, `${a.id}.json`), { force: true });
		rmSync(join(dir, `${a.id}.decision`), { force: true });
		removed++;
	}
	return removed;
}
