// Telegram long-polling channel.
//
// The existing Telegram support is webhook-only, which needs a public HTTPS
// address; the gateway binds to 127.0.0.1, so Telegram's servers can never
// reach it from a laptop. Polling inverts that: we call getUpdates ourselves,
// so the machine needs no inbound port, no tunnel and no domain, exactly like
// the personal WhatsApp daemon.
//
// Discipline (mirrors whatsapp-personal.ts):
//   - only senders in allowFrom are answered unless public access is explicit
//   - the update offset is persisted, so a restart never replays old messages
//   - one message at a time per chat: the gateway core already dedupes by
//     (channel, conversation, request id), polling must not bypass that
//   - network errors back off instead of hot-looping

import { dirname } from "node:path";
import { withDirLock } from "../utils/dir-lock.ts";
import { mkdirSync } from "node:fs";
import {
	abortableDelay,
	boundedText,
	gatewayPath,
	gatewayResponseJson,
	hasControl,
	MAX_CONFIG_BYTES,
	missingGatewayFile,
	nonNegativeInteger,
	plainRecord,
	readGatewayFile,
	safeJson,
	telegramId,
	telegramToken,
	writeGatewayFile,
} from "./security.ts";
import type { GatewayCore } from "./core.ts";
import { message } from "./channels.ts";

export interface TelegramPollConfig {
	/** Bot token from BotFather. */
	token: string;
	/** Profile the agent runs under. */
	profile: string;
	/** Chat ids allowed to talk to the bot. */
	allowFrom: string[];
	/** Empty allowFrom is accepted only when this is explicitly true. */
	allowPublic?: boolean;
	/** Where the update offset is persisted across restarts. */
	statePath: string;
	/** Seconds to hold each long-poll open. */
	pollSeconds?: number;
}

interface TgUpdate {
	update_id: number;
	message?: {
		text?: string;
		chat?: { id?: number | string };
		from?: { id?: number | string; username?: string };
	};
}

export function loadTelegramOffset(path: string): number {
	let parsed: unknown;
	try {
		const file = readGatewayFile(path, MAX_CONFIG_BYTES);
		if (file.mode & 0o022)
			throw new Error("Telegram offset writable by others");
		parsed = safeJson(file.text);
	} catch (err) {
		if (missingGatewayFile(err)) return 0;
		throw new Error(
			`cannot parse Telegram offset state ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Telegram offset state ${path} must be a JSON object`);
	}
	const offset = (parsed as { offset?: unknown }).offset;
	if (!nonNegativeInteger(offset)) {
		throw new Error(`Telegram offset state ${path} has invalid offset`);
	}
	return offset;
}

export function saveTelegramOffset(path: string, offset: number): void {
	if (!nonNegativeInteger(offset)) throw new Error("invalid Telegram offset");
	const target = gatewayPath(path);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	withDirLock(
		`${target}.lock`,
		() => {
			if (offset < loadTelegramOffset(target))
				throw new Error("Telegram offset rollback");
			writeGatewayFile(
				target,
				`${JSON.stringify({ offset })}\n`,
				MAX_CONFIG_BYTES,
			);
		},
		5000,
	);
}

export async function sendTelegramMessage(
	token: string,
	chatId: string,
	text: string,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<boolean> {
	if (
		!telegramToken(token) ||
		!telegramId(chatId) ||
		!boundedText(text, 1_000_000) ||
		signal?.aborted
	)
		return false;
	// Telegram rejects messages over 4096 chars; split rather than lose the tail.
	const chunks: string[] = [];
	for (let i = 0; i < text.length; i += 3800)
		chunks.push(text.slice(i, i + 3800));
	let ok = true;
	for (const chunk of chunks.length ? chunks : [""]) {
		if (signal?.aborted) return false;
		try {
			const timeout = AbortSignal.timeout(20_000);
			const requestSignal = signal
				? AbortSignal.any([signal, timeout])
				: timeout;
			const r = await fetchImpl(
				`https://api.telegram.org/bot${token}/sendMessage`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ chat_id: chatId, text: chunk }),
					signal: requestSignal,
					redirect: "error",
				},
			);
			const body = await gatewayResponseJson(r, requestSignal);
			if (body.ok !== true || !plainRecord(body.result)) ok = false;
		} catch {
			ok = false;
		}
	}
	return ok;
}

export async function runTelegramPoll(
	core: GatewayCore,
	config: TelegramPollConfig,
	opts: Parameters<typeof pollTelegram>[2] = {},
): Promise<void> {
	if (typeof core.runPoller === "function")
		return core.runPoller(
			(signal) => pollTelegram(core, config, { ...opts, signal }),
			opts.signal,
		);
	return pollTelegram(core, config, opts);
}

/** Run the polling loop until `signal` aborts. Network failures are retried. */
async function pollTelegram(
	core: GatewayCore,
	config: TelegramPollConfig,
	opts: {
		signal?: AbortSignal;
		fetchImpl?: typeof fetch;
		log?: (m: string) => void;
		/** Test hook: stop after this many loop iterations. */
		maxIterations?: number;
	} = {},
): Promise<void> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const log = opts.log ?? (() => {});
	if (
		!Array.isArray(config.allowFrom) ||
		config.allowFrom.some((id) => typeof id !== "string" || !telegramId(id))
	)
		throw new Error("invalid Telegram allowFrom");
	const allow = new Set(config.allowFrom);
	if (allow.size === 0 && config.allowPublic !== true) {
		throw new Error(
			"Telegram polling requires a non-empty allowFrom list; set allowPublic=true only for an intentionally public bot",
		);
	}
	const pollSeconds =
		config.pollSeconds === undefined ? 25 : config.pollSeconds;
	if (!Number.isInteger(pollSeconds) || pollSeconds < 1 || pollSeconds > 50) {
		throw new Error("Telegram pollSeconds must be an integer from 1 to 50");
	}
	if (
		config.allowPublic !== undefined &&
		typeof config.allowPublic !== "boolean"
	)
		throw new Error("invalid Telegram public flag");
	if (
		typeof config.profile !== "string" ||
		!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(config.profile) ||
		hasControl(config.profile)
	)
		throw new Error("invalid Telegram profile");
	if (
		opts.maxIterations !== undefined &&
		!nonNegativeInteger(opts.maxIterations)
	)
		throw new Error("invalid Telegram iteration limit");
	let offset = loadTelegramOffset(config.statePath);
	if (opts.maxIterations === 0) return;
	if (!telegramToken(config.token))
		throw new Error("invalid Telegram bot token");
	let backoffMs = 0;
	let iterations = 0;

	log(
		`[telegram] polling as profile '${config.profile}' (offset ${offset}, allow ${allow.size || "PUBLIC"})`,
	);

	while (!opts.signal?.aborted) {
		if (opts.maxIterations !== undefined && iterations >= opts.maxIterations)
			return;
		iterations++;
		let updates: TgUpdate[] = [];
		try {
			const timeout = AbortSignal.timeout((pollSeconds + 10) * 1000);
			const requestSignal = opts.signal
				? AbortSignal.any([opts.signal, timeout])
				: timeout;
			const r = await fetchImpl(
				`https://api.telegram.org/bot${config.token}/getUpdates?timeout=${pollSeconds}&offset=${offset}`,
				{ signal: requestSignal, redirect: "error" },
			);
			const body = await gatewayResponseJson(r, requestSignal);
			if (
				body.ok !== true ||
				!Array.isArray(body.result) ||
				body.result.length > 100
			) {
				throw new Error("getUpdates returned an invalid response");
			}
			updates = body.result
				.filter(
					(u): u is TgUpdate =>
						plainRecord(u) &&
						nonNegativeInteger(u.update_id) &&
						u.update_id < Number.MAX_SAFE_INTEGER,
				)
				.sort((a, b) => a.update_id - b.update_id);
			backoffMs = 0;
		} catch {
			// Exponential backoff, capped: a token typo must not hammer the API.
			backoffMs = Math.min(backoffMs === 0 ? 1000 : backoffMs * 2, 60_000);
			log(`[telegram] poll failed, retrying in ${backoffMs}ms`);
			if (
				opts.signal?.aborted ||
				(opts.maxIterations !== undefined && iterations >= opts.maxIterations)
			)
				return;
			await abortableDelay(backoffMs, opts.signal);
			continue;
		}

		for (const u of updates) {
			if (opts.signal?.aborted) return;
			if (
				!nonNegativeInteger(u.update_id) ||
				u.update_id >= Number.MAX_SAFE_INTEGER ||
				u.update_id < offset
			) {
				log("[telegram] ignored malformed update without a valid update_id");
				continue;
			}
			offset = Math.max(offset, u.update_id + 1);
			if (
				!plainRecord(u.message) ||
				!plainRecord(u.message.chat) ||
				!plainRecord(u.message.from)
			)
				continue;
			const chatId = telegramId(u.message.chat.id);
			const text = u.message?.text;
			const fromId = telegramId(u.message.from.id);
			if (
				!chatId ||
				!fromId ||
				fromId.startsWith("-") ||
				!boundedText(text) ||
				!text.trim()
			)
				continue;
			if (allow.size > 0 && !allow.has(chatId) && !allow.has(fromId)) {
				log(`[telegram] ignored chat ${chatId} (not in allowFrom)`);
				continue;
			}
			log(`[telegram] accepted chat ${chatId}`);
			try {
				const res = await core.handle(
					message(
						"telegram",
						chatId,
						String(u.update_id),
						config.profile,
						text,
					),
					undefined,
					opts.signal,
				);
				const reply = res.ok
					? markdownToPlainText(res.result)
					: `Nakata error: ${res.error ?? "unknown"}`;
				await sendTelegramMessage(
					config.token,
					chatId,
					reply,
					fetchImpl,
					opts.signal,
				);
			} catch (e) {
				if (opts.signal?.aborted) return;
				const msg =
					e instanceof Error && boundedText(e.message)
						? e.message
						: "request failed";
				log(`[telegram] handle failed for ${chatId}`);
				await sendTelegramMessage(
					config.token,
					chatId,
					`Nakata error: ${msg}`,
					fetchImpl,
					opts.signal,
				);
			}
		}
		if (opts.signal?.aborted) return;
		// Persist only after the batch is answered, so a crash mid-batch replays
		// that batch instead of silently dropping the user's question.
		try {
			saveTelegramOffset(config.statePath, offset);
		} catch (err) {
			log(
				`[telegram] failed to persist offset ${offset}: ${err instanceof Error ? err.message : String(err)}`,
			);
			throw err;
		}
	}
}

/**
 * Flatten agent markdown into text that reads correctly in a chat bubble.
 */
export function markdownToPlainText(md: string): string {
	const src = md.replace(/\r\n/g, "\n");
	const out: string[] = [];
	const lines = src.split("\n");
	let inFence = false;

	const isTableRow = (l: string): boolean => /^\s*\|.*\|\s*$/.test(l);
	const isSeparator = (l: string): boolean =>
		/^\s*\|?[\s:|-]*-{2,}[\s:|-]*\|?\s*$/.test(l);
	const cells = (l: string): string[] =>
		l
			.trim()
			.replace(/^\||\|$/g, "")
			.split("|")
			.map((c) => inline(c.trim()));

	function inline(s: string): string {
		return s
			.replace(/```/g, "")
			.replace(/`([^`]+)`/g, "$1")
			.replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, "$1$2")
			.replace(/~~([^~]+)~~/g, "$1")
			.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
	}

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}
		if (isTableRow(line) && isSeparator(lines[i + 1] ?? "")) {
			const head = cells(line);
			i += 1;
			const rows: string[][] = [];
			while (i + 1 < lines.length && isTableRow(lines[i + 1] ?? "")) {
				i += 1;
				rows.push(cells(lines[i] ?? ""));
			}
			for (const r of rows) {
				if (head.length === 2 && r.length === 2) {
					out.push(`• ${r[0]}: ${r[1]}`);
				} else {
					out.push(
						`• ${r
							.map((c, idx) => (head[idx] ? `${head[idx]}: ${c}` : c))
							.filter(Boolean)
							.join(" · ")}`,
					);
				}
			}
			out.push("");
			continue;
		}
		if (/^\s*#{1,6}\s+/.test(line)) {
			out.push(inline(line.replace(/^\s*#{1,6}\s+/, "")));
			continue;
		}
		if (/^\s*([-*_])\s*\1\s*\1[\s-*_]*$/.test(line)) continue;
		const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
		if (bullet) {
			out.push(`${bullet[1]}• ${inline(bullet[2] ?? "")}`);
			continue;
		}
		out.push(inline(line));
	}
	return out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
