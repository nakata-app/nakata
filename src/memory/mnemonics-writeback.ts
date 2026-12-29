import { createHash } from "node:crypto";
import { basename } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { profileMemoryNamespace } from "../profile/runtime.ts";
import type { FetchLike } from "./mnemonics-turn.ts";
import { trackMemoryOperation } from "./pending.ts";

const DEFAULT_TIMEOUT_MS = 750;
const MAX_USER_CHARS = 1_200;
const MAX_ASSISTANT_CHARS = 2_400;

export interface WriteTurnMemoryOptions {
	userText: string;
	assistantText: string;
	cwd: string;
	sessionId: string;
	outcome?: string;
	sprScore?: number;
	signal?: AbortSignal;
	fetchImpl?: FetchLike;
	url?: string;
	timeoutMs?: number;
}

export type IngestAction = "add" | "update" | "deduplicated";

export interface IngestReceipt {
	stored: boolean;
	id?: number;
	ids: number[];
	action?: IngestAction;
	superseded?: number;
}

export interface WriteTurnMemoryResult {
	stored: boolean;
	id?: number;
	action?: string;
	superseded?: number;
}

export function parseIngestReceipt(body: unknown): IngestReceipt {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { stored: false, ids: [] };
	}
	const record = body as Record<string, unknown>;
	if (record.ok === false) {
		return { stored: false, ids: [] };
	}

	const canonical =
		record.canonical && typeof record.canonical === "object" && !Array.isArray(record.canonical)
			? (record.canonical as Record<string, unknown>)
			: null;

	const ids: number[] = Array.isArray(record.ids)
		? record.ids.filter(
				(id): id is number =>
					typeof id === "number" && Number.isSafeInteger(id) && id > 0,
			)
		: [];
	const canonicalId =
		canonical &&
		typeof canonical.id === "number" &&
		Number.isSafeInteger(canonical.id) &&
		canonical.id > 0
			? canonical.id
			: undefined;
	if (canonicalId !== undefined && !ids.includes(canonicalId)) {
		ids.push(canonicalId);
	}

	const rawAction =
		typeof canonical?.action === "string"
			? canonical.action
			: typeof record.action === "string"
				? record.action
				: undefined;
	const parsedAction: IngestAction | undefined =
		rawAction === "add" || rawAction === "update" || rawAction === "deduplicated"
			? rawAction
			: undefined;

	const skippedDuplicates =
		typeof record.skipped_duplicates === "number" &&
		Number.isFinite(record.skipped_duplicates)
			? Math.max(0, Math.floor(record.skipped_duplicates))
			: 0;
	const superseded =
		typeof record.superseded === "number" && Number.isFinite(record.superseded)
			? Math.max(0, Math.floor(record.superseded))
			: undefined;

	const explicitZeroStored = record.stored === 0 || record.stored === false;
	const deduplicated =
		parsedAction === "deduplicated" ||
		(record.ok === true && skippedDuplicates > 0);
	const action = parsedAction ?? (deduplicated ? "deduplicated" : undefined);
	const stored =
		(ids.length > 0 && !explicitZeroStored) ||
		deduplicated ||
		(canonicalId !== undefined && action !== undefined);

	const id = canonicalId ?? ids[0];
	return {
		stored,
		...(id !== undefined ? { id } : {}),
		ids,
		...(action !== undefined ? { action } : {}),
		...(superseded !== undefined ? { superseded } : {}),
	};
}

// Match complete worktree paths before generic temporary paths. In particular,
// a home-prefix must not remain when redacting an absolute peer worktree.
const EPHEMERAL_PATH_LEAK_RE =
	/(?:\/(?:Users|home)\/[^/\s]+|~)?\/(?:\.svelka|\.nakata|\.git)\/(?:peer-)?worktrees\/[^\s'",;)]+|(?:\.svelka|\.nakata|\.git)\/(?:peer-)?worktrees\/[^\s'",;)]+|\/(?:private\/)?(?:var\/tmp|tmp|var\/folders)\/[^\s'",;)]+/g;

/** Terminal-RSI RSR leakage filter (q_leak) for persisted user and assistant text. */
export function sanitizeEphemeralLeakage(value: string): string {
	return value.replace(EPHEMERAL_PATH_LEAK_RE, (match) =>
		/\/(?:peer-)?worktrees\//.test(match) ? "<worktree>" : "<ephemeral>",
	);
}

function normalized(value: string): string {
	return redactSecrets(sanitizeEphemeralLeakage(value)).text
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function bounded(value: string, max: number): string {
	return normalized(value).slice(0, max);
}

function boundedOutcome(value: string): string {
	const cleaned = normalized(value);
	if (cleaned.length <= MAX_ASSISTANT_CHARS) return cleaned;
	const separator = " … ";
	const tailBudget = Math.floor(MAX_ASSISTANT_CHARS * 0.55);
	const marker = cleaned.lastIndexOf("Verified runbook:");
	// Keep the whole verified tail when it fits, not just arbitrary last bytes.
	const tailStart = marker >= 0 && cleaned.length - marker <= tailBudget
		? marker : cleaned.length - tailBudget;
	const tail = cleaned.slice(tailStart);
	return cleaned.slice(0, MAX_ASSISTANT_CHARS - separator.length - tail.length) +
		separator + tail;
}

export function turnMemoryCanonicalKey(
	sessionId: string,
	userText: string,
	verified = true,
): string {
	const digest = createHash("sha256")
		.update(userText.trim())
		.digest("hex")
		.slice(0, 20);
	// Backward compatibility: verified episodes retain the historical slot so
	// new verified runs continue to supersede stale verified results already
	// stored in Mnemonics. Ambient/inconclusive outcomes get a separate slot;
	// weaker evidence must never archive a previously VERIFIED memory.
	const prefix = verified ? "svelka:episode" : "svelka:episode:ambient";
	return `${prefix}:${sessionId.slice(0, 48)}:${digest}`;
}

const SYSTEM_BOILERPLATE_RE =
	/^(?:\[goal\s+check\]|<(?:system-reminder|command-message|local-command-[a-z-]+)>)/i;
const TRIVIAL_ACK_RE =
	/^(?:ok|okay|evet|hayır|hayir|tamam|devam|continue|başla|basla|başlayalım|baslayalim|yes|no|h|y|n|süper|super|harika|güzel|guzel|olur|oldu|sağol|sagol|teşekkürler|tesekkurler|thanks|\?+|\.+|\d{1,2})$/i;

/** Reject internal control prompts, system-reminder wrappers, and trivial acks from polluting memory. */
export function isLowSignalEpisodeUserText(user: string, verified: boolean): boolean {
	const trimmed = user.trim();
	if (!trimmed) return true;
	if (SYSTEM_BOILERPLATE_RE.test(trimmed)) return true;
	if (!verified) {
		const stripped = trimmed.replace(/[?!.,\s]+/g, " ").trim();
		if (!stripped || TRIVIAL_ACK_RE.test(stripped)) return true;
	}
	return false;
}

export function buildTurnMemoryPayload(options: WriteTurnMemoryOptions) {
	const user = bounded(options.userText, MAX_USER_CHARS);
	const assistant = boundedOutcome(options.assistantText);
	if (!user || !assistant) return null;
	const verified = options.outcome === "VERIFIED";
	if (isLowSignalEpisodeUserText(user, verified)) return null;
	const project = basename(options.cwd.replace(/\/+$/, "")) || options.cwd;
	const text = [
		`Nakata episode for project ${project}.`,
		`User request: ${user}`,
		`Outcome: ${assistant}`,
	].join("\n");
	return {
		texts: [text],
		ns: profileMemoryNamespace(),
		summary: (() => {
			const runbookAt = assistant.search(/Verified runbook:/i);
			return assistant.slice(runbookAt >= 0 ? runbookAt : 0, (runbookAt >= 0 ? runbookAt : 0) + 300);
		})(),
		meta: {
			kind: "episode",
			source: "svelka",
			project: options.cwd,
			cwd: options.cwd,
			session: options.sessionId,
			verified,
			strict_success: verified,
			evidence_count: 1,
			evidence_type: verified ? "verified_turn" : "ambient_turn",
			confidence: verified ? 1 : 0.55,
			...(typeof options.sprScore === "number"
				? { spr_score: options.sprScore }
				: {}),
			...(options.outcome ? { outcome: options.outcome } : {}),
		},
		// Verified work is durable default-tier memory. An inconclusive/unknown
		// outcome is still useful as short-lived episodic context, but it must
		// decay quickly instead of competing with established project facts.
		tier: verified ? 1 : 2,
		canonical_key: turnMemoryCanonicalKey(options.sessionId, user, verified),
		...(verified
			? {
					retire_canonical_keys: [
						turnMemoryCanonicalKey(options.sessionId, user, false),
					],
				}
			: {}),
	};
}


export function writeTurnMemory(
	options: WriteTurnMemoryOptions,
): Promise<WriteTurnMemoryResult | null> {
	return trackMemoryOperation(writeTurnMemoryRequest(options));
}

async function writeTurnMemoryRequest(
	options: WriteTurnMemoryOptions,
): Promise<WriteTurnMemoryResult | null> {
	if (process.env.SVELKA_MEMORY_WRITEBACK === "0") return null;
	const root = (
		options.url ??
		process.env.SVELKA_MNEMONICS_URL?.trim() ??
		""
	).replace(/\/+$/, "");
	if (!root) return null;
	if (!options.userText.trim() || options.userText.trim().startsWith("/")) return null;

	const payload = buildTurnMemoryPayload(options);
	if (!payload) return null;

	const parsedTimeout = options.timeoutMs ??
		Number.parseInt(process.env.SVELKA_MEMORY_WRITEBACK_TIMEOUT_MS ?? "", 10);
	const timeoutMs =
		Number.isFinite(parsedTimeout) && parsedTimeout > 0
			? parsedTimeout
			: DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onAbort = (): void => controller.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await (options.fetchImpl ?? fetch)(`${root}/ingest`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
		if (!response.ok) return { stored: false };
		const body = (await response.json()) as unknown;
		const receipt = parseIngestReceipt(body);
		return {
			stored: receipt.stored,
			...(receipt.id !== undefined ? { id: receipt.id } : {}),
			...(receipt.action !== undefined ? { action: receipt.action } : {}),
			...(receipt.superseded !== undefined ? { superseded: receipt.superseded } : {}),
		};
	} catch {
		return { stored: false };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}