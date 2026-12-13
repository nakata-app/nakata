// Runtime plumbing for the personal WhatsApp daemon: out-of-band ban alarms,
// interim progress reporting, outbox draining, sliding rate limiters, and the
// lazy Baileys socket factory.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import type { WhatsAppPersonalConfig } from "./types.ts";
import type {
	OutboxJob,
	WASocket,
	WASocketFactory,
} from "./whatsapp-personal-types.ts";

// Long turns (bug scans, refactors) can run for minutes with zero feedback:
// the owner only sees the final message once the whole thing is done. This
// buffers real tool activity (from GatewayRunner's onProgress) and flushes ONE
// summarized "what's happening" message every FLUSH_MS, not one message per
// tool call, which would spam a busy turn. MAX_UPDATES caps total interim
// sends per turn so a runaway/huge task can't flood the chat either.
const PROGRESS_FLUSH_MS = 25_000;
const PROGRESS_MAX_UPDATES = 6;

export const OUTBOX_POLL_MS = 5000;

// A 401 (logged out / possible WhatsApp ban) takes the bot offline, and the
// bot's OWN number is the operator's normal alert channel, which is exactly
// what a ban kills. So raise an OUT-OF-BAND alarm that survives the ban: a
// persisted ALARM.txt a watchdog can poll, plus a best-effort macOS desktop
// notification. Every step is best-effort; a failed alarm never crashes the
// daemon.
export function raiseBanAlarm(
	authDir: string,
	reason: string,
	log: (m: string) => void,
): void {
	const at = new Date().toISOString();
	const safe = reason.replace(/["\\]/g, "");
	try {
		writeFileSync(
			join(authDir, "ALARM.txt"),
			`[${at}] WHATSAPP DOWN: ${safe}\n`,
			{ flag: "a", mode: 0o600 },
		);
	} catch {
		/* best-effort */
	}
	// osascript is macOS-only, and spawn failures surface as an async "error"
	// event, not a throw: without a listener they crash the process (Linux CI).
	if (platform() === "darwin") {
		try {
			const child = spawn(
				"osascript",
				[
					"-e",
					`display notification "${safe}" with title "Nakata WhatsApp DOWN"`,
				],
				{
					stdio: "ignore",
					detached: true,
				},
			);
			child.once("error", () => {
				/* best-effort */
			});
			child.unref();
		} catch {
			/* best-effort */
		}
	}
	log(`whatsapp-personal: BAN ALARM raised (${safe})`);
}

/** Summarized tool-progress sender for long-running WhatsApp agent turns. */
export function makeProgressReporter(
	sock: WASocket,
	jid: string,
	log: (message: string) => void,
) {
	let counts = new Map<string, number>();
	let sent = 0;
	let timer: ReturnType<typeof setInterval> | null = null;

	const flush = async (): Promise<void> => {
		if (counts.size === 0 || sent >= PROGRESS_MAX_UPDATES) return;
		const parts = [...counts.entries()].map(([name, n]) =>
			n > 1 ? `${name}×${n}` : name,
		);
		counts = new Map();
		sent++;
		try {
			await sock.sendMessage(jid, { text: `⏳ ${parts.join(", ")}` });
		} catch (err) {
			log(
				`whatsapp-personal: progress send failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	};

	return {
		onProgress: (line: string): void => {
			const m = /^\[tool\] (\w+)\(/.exec(line);
			if (!m) return;
			counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
		},
		start: (): void => {
			timer = setInterval(() => void flush(), PROGRESS_FLUSH_MS);
		},
		stop: (): void => {
			if (timer) clearInterval(timer);
			timer = null;
		},
	};
}

/** Build a Baileys message payload for a queued outbox job. */
export function outboxContent(job: OutboxJob): Record<string, unknown> {
	if (!job.path) {
		if (!job.text) throw new Error("outbox job needs either path or text");
		return { text: job.text };
	}
	const buf = readFileSync(job.path);
	const ext = job.path.toLowerCase().split(".").pop() ?? "";
	if (["mp4", "mov", "3gp"].includes(ext)) {
		return { video: buf, caption: job.caption, mimetype: "video/mp4" };
	}
	if (["jpg", "jpeg", "png", "webp"].includes(ext)) {
		return { image: buf, caption: job.caption };
	}
	return {
		document: buf,
		fileName: job.path.split("/").pop() ?? "file",
		caption: job.caption,
	};
}

/** Create a serialized outbox drainer that moves each processed job to sent/ or failed/. */
export function createOutboxDrainer(
	sock: WASocket,
	outboxDir: string,
	allow: Set<string>,
	botSent: Set<string>,
	log: (message: string) => void,
): () => Promise<void> {
	mkdirSync(join(outboxDir, "sent"), { recursive: true });
	mkdirSync(join(outboxDir, "failed"), { recursive: true });
	let draining = false;
	return async (): Promise<void> => {
		if (draining) return;
		draining = true;
		try {
			const files = readdirSync(outboxDir)
				.filter((f) => f.endsWith(".json"))
				.sort();
			for (const file of files) {
				const jobPath = join(outboxDir, file);
				try {
					const job = JSON.parse(readFileSync(jobPath, "utf8")) as OutboxJob;
					if (!job.jid || !allow.has(job.jid)) {
						throw new Error(
							`jid missing or not allow-listed: ${job.jid ?? "?"}`,
						);
					}
					const sent = await sock.sendMessage(job.jid, outboxContent(job));
					const sentId = (sent as { key?: { id?: string | null } } | undefined)
						?.key?.id;
					if (sentId) botSent.add(sentId);
					renameSync(jobPath, join(outboxDir, "sent", file));
					log(`whatsapp-personal: outbox sent ${file} -> ${job.jid}`);
				} catch (err) {
					renameSync(jobPath, join(outboxDir, "failed", file));
					log(
						`whatsapp-personal: outbox failed ${file}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} finally {
			draining = false;
		}
	};
}

/** Per-key rolling clock-hour rate limiter used by verify and free-/img caps. */
export function createHourlyLimiter(
	maxPerHour: number,
): (jid: string) => boolean {
	const windowMap = new Map<string, { hour: number; used: number }>();
	return (jid: string): boolean => {
		const hour = Math.floor(Date.now() / 3_600_000);
		const entry = windowMap.get(jid);
		const used = entry && entry.hour === hour ? entry.used : 0;
		if (used >= maxPerHour) return false;
		windowMap.set(jid, { hour, used: used + 1 });
		return true;
	};
}

/** Per-key minimum cooldown gate (e.g. for customer help nudges). */
export function createCooldownGate(
	cooldownMs: number,
): (jid: string) => boolean {
	const lastAt = new Map<string, number>();
	return (jid: string): boolean => {
		const now = Date.now();
		const last = lastAt.get(jid) ?? 0;
		if (now - last < cooldownMs) return false;
		lastAt.set(jid, now);
		return true;
	};
}

/** Default factory: a real Baileys linked-device socket. Credentials persist
 *  under authDir (created 0700). Imported lazily so nothing else pays for it. */
export function defaultSocketFactory(
	config: WhatsAppPersonalConfig,
): WASocketFactory {
	return async () => {
		const baileys = await import("@whiskeysockets/baileys");
		const makeWASocket = baileys.default;
		mkdirSync(config.authDir, { recursive: true, mode: 0o700 });
		const { state, saveCreds } = await baileys.useMultiFileAuthState(
			config.authDir,
		);
		const { version } = await baileys.fetchLatestBaileysVersion();
		// syncFullHistory so the style book can draw on more than the last handful
		// of the owner's messages when a chat is first activated.
		const sock = makeWASocket({ version, auth: state, syncFullHistory: true });
		// Not linked yet and a number is configured: ask for a pairing code once
		// the socket is ready (its first QR), so the owner can link from the same
		// phone instead of scanning a QR off another screen.
		if (config.pairingNumber && !state.creds.registered) {
			let asked = false;
			sock.ev.on("connection.update", async (u: { qr?: string }) => {
				if (!u.qr || asked) return;
				asked = true;
				try {
					const code = await sock.requestPairingCode(config.pairingNumber!);
					console.error(
						`whatsapp-personal: pairing code ${code} (WhatsApp > Linked devices > Link with phone number)`,
					);
				} catch (err) {
					asked = false;
					console.error(
						`whatsapp-personal: pairing code request failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			});
		}
		return { sock: sock as unknown as WASocket, saveCreds };
	};
}
