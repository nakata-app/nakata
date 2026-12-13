// Personal WhatsApp daemon. Unlike the HTTP channels (which react to inbound
// webhooks), this holds an outbound WhatsApp Web ("linked device") connection
// through Baileys and drives it through the same GatewayCore, so session reuse,
// idempotency and profile isolation are identical to every other channel.
//
// Discipline:
//   - never answer our OWN messages (key.fromMe), no self-reply loop
//   - only senders listed in allowFrom are processed, everyone else is ignored
//   - only "notify" upserts are handled, a reconnect must not replay history
//   - Baileys is imported lazily so the HTTP gateway and tests never load it
import {
	mkdirSync,
	readdirSync,
	renameSync,
} from "node:fs";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { platform } from "node:os";
import { join } from "node:path";
import { boundedText, exactChatJid, gatewayPath, MAX_CONFIG_BYTES, MAX_STATE_BYTES, missingGatewayFile, nonNegativeInteger, personalJid, readGatewayBytes, readGatewayFile, safeJson, validJid, validToken } from "./security.ts";
import type { GatewayCore } from "./core.ts";
import type { WhatsAppPersonalConfig } from "./types.ts";
import { maybeHandleImageGen } from "./whatsapp-image.ts";
import { maybeHandleFreeImage, takeHourlyQuota } from "./whatsapp-free-image.ts";
import {
	loadJsonBestEffort,
	saveJsonBestEffort,
	loadPaused,
	savePaused,
	safeSend,
} from "./whatsapp-util.ts";
import { loadLedger, saveLedger, banCommand } from "./whatsapp-credits.ts";
import {
	loadCustomers,
	saveCustomers,
	lookupCustomer,
	upsertCustomer,
	trySpendMonthly,
	refundMonthly,
} from "./whatsapp-customers.ts";
import {
	fetchCustomerList,
	reconcileCustomers,
	parseVerifyCode,
	verifyCode,
} from "./whatsapp-sync.ts";

// Baileys' loggedOut status (401). Kept as a literal so this module stays free
// of the heavy Baileys import; the daemon must NOT reconnect after a logout.
const LOGGED_OUT = 401;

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
	const safe = reason.slice(0, 4096).replace(/["\\\r\n]/g, "");
	try {
		appendGatewayLine(join(authDir, "ALARM.txt"), "[" + at + "] WHATSAPP DOWN: " + safe + "\n");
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
					timeout: 5000,
					killSignal: "SIGKILL",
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

// Long turns (bug scans, refactors) can run for minutes with zero feedback:
// the owner only sees the final message once the whole thing is done. This
// buffers real tool activity (from GatewayRunner's onProgress) and flushes ONE
// summarized "what's happening" message every FLUSH_MS, not one message per
// tool call, which would spam a busy turn. MAX_UPDATES caps total interim
// sends per turn so a runaway/huge task can't flood the chat either.
const PROGRESS_FLUSH_MS = 25_000;
const PROGRESS_MAX_UPDATES = 6;

function makeProgressReporter(
	sock: any,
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

// How many of the owner's own past messages (per chat) to keep as a style
// sample. Injected so the model mimics how the owner actually writes in THAT
// chat, on top of the static persona.
const DEFAULT_HISTORY_LIMIT = 100;

// How many of the newest samples to inject on any single turn. The book keeps
// up to DEFAULT_HISTORY_LIMIT; the primer uses the freshest slice so replies
// track the owner's CURRENT voice without ballooning the prompt every turn.
const PRIME_COUNT = 40;

// Structural slices of the Baileys surface we touch, so the daemon is testable
// with a fake socket and carries no dependency on Baileys' own types.
export interface WAMessageKey {
	remoteJid?: string | null;
	fromMe?: boolean | null;
	id?: string | null;
}

export interface WAMessage {
	key: WAMessageKey;
	message?: {
		conversation?: string | null;
		extendedTextMessage?: { text?: string | null } | null;
	} | null;
}

export interface WAConnectionUpdate {
	connection?: string;
	qr?: string;
	lastDisconnect?: { error?: { output?: { statusCode?: number } } } | null;
}

export interface WASocket {
	ev: {
		on(event: "connection.update", cb: (u: WAConnectionUpdate) => void): void;
		on(event: "creds.update", cb: () => void | Promise<void>): void;
		on(
			event: "messages.upsert",
			cb: (u: { type: string; messages: WAMessage[] }) => void | Promise<void>,
		): void;
		on(
			event: "messaging-history.set",
			cb: (u: { messages?: WAMessage[] }) => void | Promise<void>,
		): void;
		on(
			event: "messages.delete",
			cb: (u: { keys?: WAMessageKey[]; jid?: string; all?: boolean }) => void,
		): void;
		on(
			event: "messages.update",
			cb: (
				u: {
					key: WAMessageKey;
					update: { messageStubType?: number | string | null };
				}[],
			) => void,
		): void;
	};
	sendMessage(jid: string, content: unknown, options?: { messageId?: string }): Promise<unknown>;
}

// Per-chat rolling buffer of the owner's own outbound texts, newest kept.
export type StyleBook = Map<string, string[]>;

/** Record an owner-sent (fromMe) text into the style book, capped at limit.
 *  Returns true if it changed the book (so the caller can persist). */
export function recordSample(
	book: StyleBook,
	msg: WAMessage,
	limit: number,
): boolean {
	if (msg.key.fromMe !== true || !nonNegativeInteger(limit) || limit > 10000) return false;
	const jid = msg.key.remoteJid ?? "";
	if (!exactChatJid(jid)) return false;
	const text = extractText(msg);
	if (!text) return false;
	const arr = book.get(jid) ?? [];
	arr.push(text);
	if (arr.length > limit) arr.splice(0, arr.length - limit);
	book.set(jid, arr);
	return true;
}

/** Load a persisted style book (jid → samples). Missing/corrupt → empty. */
export function loadBook(path: string): StyleBook {
	return loadJsonBestEffort(path, new Map(), (raw) => {
		const book: StyleBook = new Map();
		for (const [jid, arr] of Object.entries(raw as Record<string, unknown>)) {
			if (exactChatJid(jid) && Array.isArray(arr)) {
				book.set(
					jid,
					arr.filter((s): s is string => boundedText(s)).slice(-10000),
				);
			}
		}
		return book;
	});
}

/** Persist the style book so learning survives restarts. Best-effort, 0600. */
export function saveBook(path: string, book: StyleBook): void {
	const obj: Record<string, string[]> = Object.create(null);
	for (const [jid, arr] of book) obj[jid] = arr;
	saveJsonBestEffort(path, obj);
}

// Deleted-message log (text only). WhatsApp lets either side delete a message
// for everyone; Baileys surfaces it as messages.delete with the message key.
// The text is gone from the phone, so the daemon keeps its own copy: every
// inbound text is archived by id on arrival, and a delete event resolves the
// id back to text and appends one JSONL line. Media is NOT archived.
export interface ArchivedInbound {
	jid: string;
	fromMe: boolean;
	text: string;
	ts: number;
}

export type InboundArchive = Map<string, ArchivedInbound>;

// Upper bound on archived texts (global, not per chat) and on a single text,
// so a busy group cannot grow the archive file without limit.
const DEFAULT_ARCHIVE_LIMIT = 2000;
const ARCHIVE_TEXT_CAP = 4000;

export function archiveKey(jid: string, id: string): string {
	return JSON.stringify([jid, id]);
}

/** Record an inbound text for later delete-resolution. Id-keyed and capped;
 *  returns true when the archive changed (so the caller can persist). */
export function recordInbound(
	archive: InboundArchive,
	msg: WAMessage,
	limit: number,
): boolean {
	const id = msg.key.id ?? "";
	const jid = msg.key.remoteJid ?? "";
	if (!validToken(id) || !exactChatJid(jid) || !nonNegativeInteger(limit) || limit > 10000) return false;
	const text = extractText(msg);
	if (!text) return false;
	const key = archiveKey(jid, id);
	archive.delete(key); // re-insertion marks it newest for eviction order
	archive.set(key, {
		jid,
		fromMe: msg.key.fromMe === true,
		text: text.slice(0, ARCHIVE_TEXT_CAP),
		ts: Date.now(),
	});
	while (archive.size > limit) {
		const oldest = archive.keys().next();
		if (oldest.done) break;
		archive.delete(oldest.value);
	}
	return true;
}

/** Load a persisted inbound archive. Missing/corrupt → empty. */
export function loadArchive(path: string): InboundArchive {
	return loadJsonBestEffort(path, new Map(), (raw) => {
		const archive: InboundArchive = new Map();
		if (typeof raw !== "object" || raw === null) return archive;
		for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
			if (typeof v !== "object" || v === null) continue;
			const e = v as Record<string, unknown>;
			if (
				!exactChatJid(e.jid) ||
				!boundedText(e.text) || e.text.length > ARCHIVE_TEXT_CAP ||
				!nonNegativeInteger(e.ts) || typeof e.fromMe !== "boolean"
			) {
				continue;
			}
			let id: unknown;
			try {
				const pair: unknown = JSON.parse(key);
				if (Array.isArray(pair) && pair.length === 2 && pair[0] === e.jid) id = pair[1];
			} catch {
				const pair = key.split("\n");
				if (pair.length === 2 && pair[0] === e.jid) id = pair[1];
			}
			if (!validToken(id)) continue;
			archive.set(archiveKey(e.jid, id), {
				jid: e.jid,
				fromMe: e.fromMe === true,
				text: e.text,
				ts: e.ts,
			});
		}
		return archive;
	}, true);
}

/** Persist the inbound archive so delete-resolution survives restarts. */
export function saveArchive(path: string, archive: InboundArchive): void {
	const obj: Record<string, ArchivedInbound> = Object.create(null);
	for (const [key, entry] of archive) obj[key] = entry;
	saveJsonBestEffort(path, obj);
}

export interface DeletedRecord {
	ts: string;
	jid: string;
	id: string;
	fromMe: boolean;
	text: string;
}

// Baileys WAMessageStubType.REVOKE, verified at runtime against the bundled
// Baileys copy. A "delete for everyone" arrives as messages.update carrying
// this stub (the text is already nulled), NOT as messages.delete (which only
// mirrors delete-for-me sync across the owner's own devices).
const REVOKE_STUB_TYPE = 1;

/** True when a messages.update entry is a "delete for everyone" revoke. */
export function isRevokeUpdate(update: {
	messageStubType?: number | string | null;
}): boolean {
	return (
		update.messageStubType === REVOKE_STUB_TYPE ||
		update.messageStubType === "REVOKE"
	);
}

/** Resolve a deleted message key against the archive. Consumes the entry so
 *  the archive stays bounded; returns null when the text was never seen
 *  (daemon was offline, or the message predates this feature). */
export function resolveDeleted(
	archive: InboundArchive,
	key: WAMessageKey,
): DeletedRecord | null {
	const id = key.id ?? "";
	const jid = key.remoteJid ?? "";
	if (!validToken(id) || !exactChatJid(jid)) return null;
	const composite = archiveKey(jid, id);
	const hit = archive.get(composite);
	if (!hit) return null;
	archive.delete(composite);
	return {
		ts: new Date().toISOString(),
		jid,
		id,
		fromMe: hit.fromMe,
		text: hit.text,
	};
}

function appendGatewayLine(path: string, line: string): void {
	const target = gatewayPath(path);
	let previous = "";
	try { previous = readGatewayFile(target, MAX_STATE_BYTES).text; }
	catch (err) { if (!missingGatewayFile(err)) throw err; }
	if (Buffer.byteLength(previous) + Buffer.byteLength(line) > MAX_STATE_BYTES) throw new Error("gateway log too large");
	atomicWriteFile(target, previous + line);
}

/** Append one deleted-message line (JSONL). Returns whether it reached disk. */
export function appendDeleted(path: string, rec: DeletedRecord): boolean {
	try {
		if (!exactChatJid(rec.jid) || !validToken(rec.id) || !boundedText(rec.text) ||
			typeof rec.fromMe !== "boolean" || !Number.isFinite(Date.parse(rec.ts))) return false;
		appendGatewayLine(path, JSON.stringify(rec) + "\n");
		return true;
	} catch {
		return false;
	}
}

// Owner control commands, sent by the owner (fromMe) in a chat to pause/resume
// the bot there. Matched on the whole message (trimmed, lowercased) so a normal
// message that merely contains "stop" never trips it.
// "1" duraklat, "2" devam: sahip sohbeti elle devralmak isteyince tek karakterle
// Owner control commands (pause/resume) shared with the iMessage gateway.
import { controlCommand } from "./control-command.ts";

/** Mizah izninin verilme olasiligi. Modele "rastgele komik ol" demek ise
 *  yaramaz (modeller rastgeleligi beceremez, ya her turda espri yapar ya hic),
 *  o yuzden zar KODDA atilir ve izin cumlesi prompt'a ya girer ya girmez. */
const MIZAH_OLASILIK = 0.3;

/** Build a primer from the owner's real messages in this chat, so the reply
 *  mimics their actual voice, not just the static persona rules.
 *
 *  @param mizahIzni Testler icin enjekte edilebilir; verilmezse zar atilir. */
export function buildStylePrimer(
	samples: string[],
	incoming: string,
	mizahIzni: boolean = Math.random() < MIZAH_OLASILIK,
): string {
	const lines = samples
		.map((s) => `- ${s.replace(/\s+/g, " ").trim()}`)
		.join("\n");
	// Humor: if permission was not granted, ban it explicitly, otherwise the
	// model makes jokes every turn. Even when granted, the "if context
	// permits" condition stays — no forcing.
	const mizah = mizahIzni
		? "bu mesajda espri yapmana izin var, AMA sadece baglam gercekten musaitse. konu ciddiyse, biri bir sey soruyorsa veya is konusuluyorsa espri yapma. zorlama bir sakadansa hic yapma."
		: "bu mesajda espri yapma, komiklik deneme. duz cevap ver.";
	return [
		"asagidakiler senin bu sohbette gecmiste yazdigin gercek mesajlarindir. tam bu uslupla, ayni kelime, ton ve kisalikta yaz:",
		lines,
		"",
		"kural: asla ':)' smiley yazma, seni ele veriyor. ayrica yukaridaki ornek mesajlarda gecmeyen kendi doldurma kelimelerini (knk, kanka, dostum gibi) ekleme; sadece o mesajlardaki kelime ve uslubu kullan.",
		"",
		mizah,
		"",
		// Noktalama: kisa mesajda nokta/virgul WhatsApp'ta resmi ve soguk duruyor,
		// gercek insan kisa yazarken noktalama koymuyor. Uzun metinde ise
		// noktalamasiz yazi okunmuyor, o yuzden esik uzunluga bagli.
		"noktalama: cevabin kisaysa (bir iki cumle) nokta, virgul, unlem koyma, duz yaz. cevabin uzunsa normal noktalama kullan, yoksa okunmuyor.",
		"",
		"simdi su gelen mesaja yukaridaki kendi uslubunla cevap ver:",
		incoming,
	].join("\n");
}

export type WASocketFactory = () => Promise<{
	sock: WASocket;
	saveCreds: () => Promise<void>;
}>;

export interface WhatsAppPersonalDeps {
	socketFactory: WASocketFactory;
	onQr?: (qr: string) => void;
	onClose?: (shouldReconnect: boolean) => void;
	log?: (message: string) => void;
	historyLimit?: number;
	/** Where to persist the style book. Defaults to <authDir>/stylebook.json. */
	bookPath?: string;
	/** Injectable for smoke tests; production uses the free Flux bridge. */
	handleFreeImage?: typeof maybeHandleFreeImage;
	/** Injectable image-album debounce for smoke tests. */
	imageAlbumWindowMs?: number;
	/** Where to persist the paying-customer registry. Defaults to
	 *  <authDir>/customers.json. */
	customersPath?: string;
	/** Out-of-band alarm on a 401 (logout / possible ban). Injectable for
	 *  tests; production writes ALARM.txt + a desktop notification. */
	onAlarm?: (reason: string) => void;
	/** Injectable fetch for the customer-sync/verify calls (tests). */
	fetchImpl?: typeof fetch;
	/** Customer-list pull interval in ms. Default 120000. 0 disables the
	 *  periodic pull (a single startup pull still runs). */
	syncIntervalMs?: number;
	/** Where to persist the inbound-text archive. Defaults to
	 *  <authDir>/inbound-archive.json. */
	archivePath?: string;
	/** Where to append deleted-message lines (JSONL). Defaults to
	 *  <authDir>/deleted-messages.jsonl. */
	deletesPath?: string;
	/** Upper bound on archived texts. Default 2000. */
	archiveLimit?: number;
}

/** Pull plain text out of a WhatsApp message, or null if it carries none. */
export function extractText(msg: WAMessage): string | null {
	const m = msg.message;
	if (!m) return null;
	if (boundedText(m.conversation) && m.conversation.trim()) {
		return m.conversation;
	}
	const ext = m.extendedTextMessage?.text;
	if (boundedText(ext) && ext.trim()) return ext;
	return null;
}

export interface ProcessDecision {
	ok: boolean;
	jid?: string;
	text?: string;
	id?: string;
}

/** Gate a message: not ours, sender allow-listed, has text and a stable id. */
export function shouldProcess(
	msg: WAMessage,
	allow: Set<string>,
): ProcessDecision {
	if (msg.key.fromMe !== false) return { ok: false };
	const jid = msg.key.remoteJid ?? "";
	if (!exactChatJid(jid) || !allow.has(jid)) return { ok: false };
	const text = extractText(msg);
	if (!text) return { ok: false };
	const id = msg.key.id ?? "";
	if (!validToken(id)) return { ok: false };
	return { ok: true, jid, text, id };
}

// Outbox: drop a {jid, path, caption?} JSON into <authDir>/outbox and the
// daemon sends the file as media on its existing socket (no second Baileys
// connection, no creds conflict). Processed jobs move to sent/ or failed/ so a
// job never fires twice across restarts.
const OUTBOX_POLL_MS = 5000;

export interface OutboxJob {
	jid: string;
	/** Media path. Omit for a plain-text job (text is then required). */
	path?: string;
	caption?: string;
	/** Plain-text job: no media, just a message. Ignored if path is set. */
	text?: string;
}

export function outboxContent(job: OutboxJob): Record<string, unknown> {
	if (!job || !exactChatJid(job.jid) || (job.caption !== undefined && !boundedText(job.caption))) throw new Error("invalid outbox job");
	if (job.path === undefined) {
		if (!boundedText(job.text) || !job.text) throw new Error("outbox job needs either path or text");
		return { text: job.text };
	}
	if (typeof job.path !== "string" || !job.path) throw new Error("invalid outbox path");
	const buf = readGatewayBytes(job.path, MAX_STATE_BYTES).bytes;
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

/** Wire a socket to the core. Returns once listeners are attached; the live
 *  connection continues on the event loop. Reconnection is the caller's job
 *  (via onClose) so this stays synchronous and testable. */
export async function runWhatsAppPersonal(
	core: GatewayCore,
	config: WhatsAppPersonalConfig,
	deps: WhatsAppPersonalDeps,
): Promise<WASocket> {
	if (!Array.isArray(config.allowFrom) || !config.allowFrom.every(exactChatJid)) throw new Error("invalid WhatsApp allowlist");
	const allow = new Set(config.allowFrom);
	const log = deps.log ?? (() => {});
	const limit = deps.historyLimit ?? DEFAULT_HISTORY_LIMIT;
	const bookPath = deps.bookPath ?? join(config.authDir, "stylebook.json");
	// Persisted so learning survives restarts and keeps improving over time.
	const book: StyleBook = loadBook(bookPath);
	// Inbound-text archive for the deleted-message log: every text seen on
	// arrival is kept by id so a later "delete for everyone" still resolves.
	// Persisted so coverage survives restarts.
	const archivePath =
		deps.archivePath ?? join(config.authDir, "inbound-archive.json");
	const archive: InboundArchive = loadArchive(archivePath);
	const deletesPath =
		deps.deletesPath ?? join(config.authDir, "deleted-messages.jsonl");
	const archiveLimit = deps.archiveLimit ?? DEFAULT_ARCHIVE_LIMIT;
	if (!nonNegativeInteger(limit) || limit > 10000 || !nonNegativeInteger(archiveLimit) || archiveLimit > 10000) throw new Error("invalid history limits");
	const handleFreeImage = deps.handleFreeImage ?? maybeHandleFreeImage;
	// Chats where the owner paused the bot ("stop agent"). Persisted so a pause
	// survives restarts until the owner sends "start agent".
	const pausedPath = join(config.authDir, "paused.json");
	const paused = loadPaused(pausedPath);
	if ([...paused].some((jid) => !exactChatJid(jid))) throw new Error("invalid paused JID");
	// replyDefault "off": replies only in chats the owner turned on ("start
	// agent"); persisted like paused. Image generation is never gated by this.
	const replyOffByDefault = config.replyDefault === "off";
	const activePath = join(config.authDir, "active.json");
	const active = loadPaused(activePath);
	if ([...active].some((jid) => !exactChatJid(jid))) throw new Error("invalid active JID");
	const repliesOn = (jid: string): boolean =>
		replyOffByDefault ? active.has(jid) : !paused.has(jid);
	const setReplies = (jid: string, on: boolean): void => {
		if (on) {
			paused.delete(jid);
			active.add(jid);
		} else {
			paused.add(jid);
			active.delete(jid);
		}
		const saved = replyOffByDefault
			? savePaused(pausedPath, paused) && savePaused(activePath, active)
			: savePaused(activePath, active) && savePaused(pausedPath, paused);
		if (!saved) {
			paused.add(jid);
			active.delete(jid);
			savePaused(pausedPath, paused);
			savePaused(activePath, active);
			log("whatsapp-personal: reply-state persistence failed; chat paused");
		}
	};
	// Credit + ban ledger: banned chats are fully ignored; paid renders are
	// metered per chat per day. Persisted so both survive restarts.
	const ledgerPath = join(config.authDir, "credits.json");
	const ledger = loadLedger(ledgerPath);
	// Paying-customer registry: maps a subscriber's WhatsApp number to their
	// plan + monthly image quota. A number NOT in here gets image generation
	// only if allow-listed (owner's own chats); a stranger gets nothing.
	const customersPath =
		deps.customersPath ?? join(config.authDir, "customers.json");
	const customers = loadCustomers(customersPath);
	// Out-of-band ban/logout alarm (see raiseBanAlarm). Injectable for tests.
	const onAlarm =
		deps.onAlarm ??
		((reason: string) => raiseBanAlarm(config.authDir, reason, log));
	// Automatic Lemon->registry sync (optional). Pull the worker's customer
	// list and reconcile; a failed fetch is a no-op so the registry is never
	// wiped by a blip. A cancellation is revoked within one interval.
	const sync = config.customerSync;
	const fetchImpl = deps.fetchImpl ?? fetch;
	let syncing = false;
	const runSync = async (): Promise<void> => {
		if (!sync || syncing) return;
		syncing = true;
		try {
			const remote = await fetchCustomerList(sync.listUrl, sync.token, fetchImpl);
			if (!remote) return;
			reconcileCustomers(customers, remote);
			if (!saveCustomers(customersPath, customers)) {
				for (const [jid, customer] of customers.byJid) customers.byJid.set(jid, { ...customer, active: false });
				log("whatsapp-personal: customer sync persistence failed; customer access disabled");
				return;
			}
		log(`whatsapp-personal: customer sync applied (${remote.length} records)`);
		} finally { syncing = false; }
	};
	// Rate-limit code redemption per number so a guessed-code brute force (and
	// reply-spam) is bounded. Codes are ~2e9 wide, so 5/hour makes guessing
	// hopeless while a real customer retries freely.
	const VERIFY_MAX_PER_HOUR = 5;
	const verifyWindow = new Map<string, { hour: number; used: number }>();
	const verifyDue = (jid: string): boolean =>
		takeHourlyQuota(verifyWindow, jid, Date.now(), VERIFY_MAX_PER_HOUR);
	// Rate-limit the "how to use me" nudge to a registered customer so an idle
	// chat is never spammed and no reply-loop can form.
	const CUSTOMER_HELP =
		'Send a photo with a caption describing what you want (e.g. "imagine studio lighting"), ' +
		'or generate a new image with "/img <description>".';
	const CUSTOMER_HELP_COOLDOWN_MS = 6 * 60 * 60 * 1000;
	const customerHelpAt = new Map<string, number>();
	const customerHelpDue = (jid: string): boolean => {
		const last = customerHelpAt.get(jid) ?? 0;
		if (Date.now() - last < CUSTOMER_HELP_COOLDOWN_MS) return false;
		customerHelpAt.set(jid, Date.now());
		return true;
	};
	// Free "/img" costs no KIE money, but it hits a SHARED free backend
	// (Pollinations/HF). Without a cap one customer can spam it and exhaust the
	// backend for everyone, so meter it per customer per rolling hour. In-memory
	// is fine: a restart resetting the window is harmless for a rate limit.
	const freeImgWindow = new Map<string, { hour: number; used: number }>();
	const freeImgAllowed = (jid: string): boolean => takeHourlyQuota(freeImgWindow, jid);
	// Mirror of whatsapp-free-image.ts's trigger, so we can meter a "/img"
	// BEFORE it reaches the shared backend.
	const isFreeImgCmd = (text: string): boolean =>
		/^\/img(?:\s|$)/i.test(text.trim());
	// Message ids the daemon itself sent. The bot's own replies are fromMe too;
	// without this they would poison the style book and the voice would drift
	// toward the model's output instead of the owner's real writing.
	const botSent = new Set<string>();
	const { sock: transport, saveCreds } = await deps.socketFactory();
	const rememberSent = (jid: string, id: string): void => {
		const key = archiveKey(jid, id);
		botSent.delete(key);
		botSent.add(key);
		while (botSent.size > 10000) {
			const first = botSent.values().next();
			if (first.done) break;
			botSent.delete(first.value);
		}
	};
	const isBotSent = (msg: WAMessage): boolean =>
		exactChatJid(msg.key.remoteJid) && validToken(msg.key.id) &&
		botSent.has(archiveKey(msg.key.remoteJid, msg.key.id));
	const sock = new Proxy(transport, {
		get(target, key, receiver) {
			if (key !== "sendMessage") {
				const value: unknown = Reflect.get(target, key, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return async (jid: string, content: unknown): Promise<unknown> => {
				if (!exactChatJid(jid)) throw new Error("invalid outgoing JID");
				const messageId = randomBytes(16).toString("hex").toUpperCase();
				rememberSent(jid, messageId);
				const sent = await target.sendMessage(jid, content, { messageId });
				const sentId = (sent as { key?: { id?: unknown } } | undefined)?.key?.id;
				if (validToken(sentId)) rememberSent(jid, sentId);
				return sent;
			};
		},
	});

	// Outbox drain: one tick at a time (draining flag), jobs only to allow-listed
	// jids, and every job leaves the directory exactly once (sent/ or failed/).
	const outboxDir = gatewayPath(join(config.authDir, "outbox"));
	mkdirSync(gatewayPath(join(outboxDir, "sent")), { recursive: true, mode: 0o700 });
	mkdirSync(gatewayPath(join(outboxDir, "failed")), { recursive: true, mode: 0o700 });
	let outboxTimer: ReturnType<typeof setInterval> | null = null;
	let draining = false;
	let sendPending = false;
	const sendOutbox = async (job: OutboxJob, timeout: number): Promise<void> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const content = outboxContent(job);
		sendPending = true;
		const pending = Promise.resolve().then(() => sock.sendMessage(job.jid, content));
		void pending.then(() => { sendPending = false; }, () => { sendPending = false; });
		try {
			await Promise.race([pending, new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("outbox send deadline")), Math.max(1, timeout));
			})]);
		} finally { if (timer) clearTimeout(timer); }
	};
	const drainOutbox = async (): Promise<void> => {
		if (draining || sendPending) return;
		draining = true;
		const deadline = Date.now() + 10000;
		try {
			const files = readdirSync(outboxDir)
				.filter((f) => f.endsWith(".json"))
				.sort().slice(0, 50);
			for (const file of files) {
				if (Date.now() >= deadline || sendPending) break;
				const jobPath = join(outboxDir, file);
				try {
					const job = safeJson(readGatewayFile(jobPath, MAX_CONFIG_BYTES).text) as OutboxJob;
					if (!job || !exactChatJid(job.jid) || !allow.has(job.jid)) {
						throw new Error(
							`jid missing or not allow-listed: ${job.jid ?? "?"}`,
						);
					}
					await sendOutbox(job, deadline - Date.now());
					renameSync(jobPath, gatewayPath(join(outboxDir, "sent", file)));
					log(`whatsapp-personal: outbox sent ${file} -> ${job.jid}`);
				} catch (err) {
					renameSync(jobPath, gatewayPath(join(outboxDir, "failed", file)));
					log(
						`whatsapp-personal: outbox failed ${file}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} finally {
			draining = false;
		}
	};

	const learn = (msg: WAMessage): void => {
		if (isBotSent(msg)) return; // skip our own replies
		if (recordSample(book, msg, limit)) saveBook(bookPath, book);
	};

	sock.ev.on("creds.update", saveCreds);

	// Initial history sync (Baileys removed its built-in store in v7): harvest the
	// owner's own past messages so replies can mimic their real voice.
	sock.ev.on("messaging-history.set", (h) => {
		for (const m of h.messages ?? []) learn(m);
	});

	sock.ev.on("connection.update", (u) => {
		if (u.qr) {
			if (deps.onQr) deps.onQr(u.qr);
			else
				log("whatsapp-personal: scan the QR in your WhatsApp linked devices");
		}
		if (u.connection === "open") {
			log("whatsapp-personal: connected");
			if (!outboxTimer)
				outboxTimer = setInterval(() => void drainOutbox(), OUTBOX_POLL_MS);
		}
		if (u.connection === "close") {
			if (outboxTimer) {
				clearInterval(outboxTimer);
				outboxTimer = null;
			}
			const status = u.lastDisconnect?.error?.output?.statusCode;
			const reconnect = status !== LOGGED_OUT;
			log(
				`whatsapp-personal: closed (status ${status ?? "?"}, reconnect ${reconnect})`,
			);
			// A 401 = logged out / possible ban: the service is down for EVERY
			// customer at once, so alarm out-of-band. Transient closes reconnect
			// silently and must not alarm.
			if (status === LOGGED_OUT)
				onAlarm(`logged out / possible ban (status ${status})`);
			deps.onClose?.(reconnect);
		}
	});

	// One reply turn through GatewayCore. Shared by the normal inbound path
	// (style-primed) and the owner's self-chat path (plain command text).
	const dispatchTurn = async (
		jid: string,
		incoming: string,
		requestId: string,
		usePrimer: boolean,
	): Promise<void> => {
		// Prime EVERY turn with the freshest slice of the owner's real messages
		// so the voice keeps tracking how they write now (self-improving), not a
		// one-time snapshot. Empty book → plain text (static persona still applies).
		const samples = usePrimer ? (book.get(jid) ?? []) : [];
		const text =
			samples.length > 0
				? buildStylePrimer(samples.slice(-PRIME_COUNT), incoming)
				: incoming;
		if (!boundedText(text)) return;
		const progress = makeProgressReporter(sock, jid, log);
		try {
			progress.start();
			const response = await core.handle(
				{
					channel: "whatsapp-personal",
					conversationId: jid,
					requestId,
					profile: config.profile,
					text,
				},
				progress.onProgress,
			);
			if (response.ok && boundedText(response.result) && response.result.trim()) {
				// Voice messages OFF (2026-07-21): Chatterbox's free ZeroGPU quota is
				// daily and drains quickly; once it ran out it fell back to text
				// anyway. synthesizeVoiceNote() still exists; it can be reconnected
				// once the quota/service becomes more reliable.
				await sock.sendMessage(jid, { text: response.result });
			} else if (!response.ok) {
				log(
					`whatsapp-personal: turn failed for ${jid}: ${response.error ?? "unknown"}`,
				);
			}
		} catch (err) {
			log(
				`whatsapp-personal: dispatch error: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			progress.stop();
		}
	};

	sock.ev.on("messages.upsert", async (u) => {
		for (const msg of u.messages) {
			if (!msg?.key || !exactChatJid(msg.key.remoteJid) || !validToken(msg.key.id) || typeof msg.key.fromMe !== "boolean") continue;
			// The owner's own sends: a control command ("stop agent"/"start agent")
			// pauses/resumes THIS chat and is never learned; anything else feeds the
			// style book (minus the bot's own replies).
			if (msg.key.fromMe) {
				// The daemon's own replies are fromMe too. Drop them before ANY
				// handler, otherwise a reply that happens to start with a trigger
				// word could fire controls/image-gen, and the self-chat dispatch
				// below would loop forever on its own answers.
				if (isBotSent(msg)) continue;
				// Delete-log archive: keep every inbound text by id so a later
				// "delete for everyone" can still be resolved to its text.
				// Runs for history appends too, not just live notifies.
				if (recordInbound(archive, msg, archiveLimit)) {
					saveArchive(archivePath, archive);
				}
				const own = extractText(msg);
				// Reconnect/history append may contain old owner commands. Learn those
				// messages, but never execute controls or image generation twice.
				if (u.type !== "notify") {
					learn(msg);
					continue;
				}
				const cmd = own ? controlCommand(own) : null;
				if (cmd) {
					const jid = msg.key.remoteJid ?? "";
					if (jid) {
						setReplies(jid, cmd !== "pause");
						log(`whatsapp-personal: ${cmd} for ${jid}`);
					}
					continue;
				}
				// Owner-only ban control: "ban agent" in a chat blocks that chat
				// completely (text replies AND image gen); "unban agent" lifts it.
				const banCmd = own ? banCommand(own) : null;
				if (banCmd) {
					const jid = msg.key.remoteJid ?? "";
					if (jid) {
						if (banCmd === "ban") ledger.banned.add(jid);
						else ledger.banned.delete(jid);
						if (!saveLedger(ledgerPath, ledger)) {
							ledger.banned.add(jid);
							log("whatsapp-personal: ban persistence failed; chat stays banned");
						}
						log(`whatsapp-personal: ${banCmd} for ${jid}`);
					}
					continue;
				}
				// Owner-only image generation: YOU send an image whose caption starts
				// with "imagine" and the bot renders it (i2i) and replies with
				// the result. Pause only mutes model text replies; /imagine still runs
				// so "botu sustur" does not kill image gen. A normal owner text is not
				// an image, so it falls through to learn() untouched. Others' images
				// are never processed.
				{
					const ownJid = msg.key.remoteJid ?? "";
					// Self-chat ("Message Yourself") always counts as allowed: its jid is
					// the bot's own number OR own LID, which WhatsApp addresses
					// inconsistently; normalize only the device suffix, never the domain.
					const remoteUser = ownJid;
					const me = (sock as any).user;
					const selfUsers = [me?.id, me?.lid].map(personalJid);
					const isSelf = selfUsers.includes(remoteUser);
					if (exactChatJid(ownJid) && !ledger.banned.has(ownJid)) {
						// Free Flux ("img"): available in ANY of the owner's own chats.
						// It's fromMe (always the operator) and costs nothing, so no
						// allow-list gate, just the ban check above.
						const freeHandled = own && isFreeImgCmd(own) && !freeImgAllowed(ownJid) ? true : await handleFreeImage(sock, own, ownJid, {
							log,
						});
						if (freeHandled) continue;
						// Paid kie i2i ("imagine"+image): real KIE money, so keep it
						// gated to the self-chat or an allow-listed chat.
						if (isSelf || allow.has(ownJid)) {
							// No trySpend on the owner path: the owner (you) generates
							// UNLIMITED from WhatsApp. The daily cap only ever applied to the
							// owner's own chats; paying customers are metered separately
							// (monthly quota) and the svelka CLI keeps its own image quota.
							const handled = await maybeHandleImageGen(sock, msg, ownJid, {
								log,
								albumWindowMs: deps.imageAlbumWindowMs,
								outboxDir,
							});
							if (handled) continue;
						}
					}
					// Self-chat text = the owner's command center: run the full agent
					// and answer in the same chat. No style primer, this is svelka
					// management, not voice mimicry, and the message is NOT learned
					// (it's a command, not a writing sample). Loop safety: bot replies
					// were already dropped above via botSent.
					if (
						isSelf &&
						own &&
						msg.key.id &&
						repliesOn(ownJid) &&
						!ledger.banned.has(ownJid)
					) {
						await dispatchTurn(ownJid, own, msg.key.id, false);
						continue;
					}
				}
				learn(msg);
				continue;
			}
			if (u.type !== "notify") continue;
			// Paying-customer path: a registered, active subscriber messaging the
			// bot from a NON-allowlisted number gets IMAGE GENERATION ONLY. The
			// full agent (dispatchTurn) and voice-mimic are NEVER exposed to a
			// customer. An unregistered number is dropped silently: no reply, no
			// spend, so a stranger can neither drain KIE budget nor start a loop.
			{
				const custJid = msg.key.remoteJid ?? "";
				if (validJid(custJid) && custJid.endsWith("@s.whatsapp.net") && !msg.key.fromMe && !allow.has(custJid)) {
					const cust = lookupCustomer(customers, custJid);
					if (!cust) {
						// Unregistered: the ONLY thing we answer is a valid-looking
						// linking code (SVK-XXXXXX). Ordinary/spam text stays a silent
						// drop, so a stranger can never make the personal number reply.
						if (sync) {
							const code = parseVerifyCode(extractText(msg));
							if (code && verifyDue(custJid)) {
								const vr = await verifyCode(
									sync.verifyUrl,
									sync.token,
									custJid,
									code,
									fetchImpl,
								);
								if (vr?.ok) {
									const previous = customers.byJid.get(custJid);
									upsertCustomer(customers, custJid, {
										email: vr.email,
										tier: vr.tier,
										active: true,
										linkedAt: new Date().toISOString(),
									});
									if (!saveCustomers(customersPath, customers)) {
										if (previous) customers.byJid.set(custJid, previous);
										else customers.byJid.delete(custJid);
										log("whatsapp-personal: customer link persistence failed");
										continue;
									}
									log(
										`whatsapp-personal: customer linked via code (${custJid}, ${vr.tier})`,
									);
									await safeSend(sock, custJid, {
										text: 'Connected. Send a photo with a caption describing what you want, or generate a new image with "/img <description>".',
									});
								} else if (vr && !vr.ok) {
									await safeSend(sock, custJid, {
										text: "The code is invalid or has already been used. Send your current code from Nakata.",
									});
								}
								// vr === null (worker unreachable): stay silent, they retry.
							}
						}
						continue;
					}
					if (ledger.banned.has(custJid)) continue;
					// Free Flux ("/img <prompt>"): no KIE cost, but capped per customer
					// per hour so one spammer cannot starve the shared free backend.
					const custText = extractText(msg) ?? "";
					if (isFreeImgCmd(custText)) {
						if (!freeImgAllowed(custJid)) {
							log(
								`whatsapp-personal: free /img rate cap hit for ${custJid}, dropped`,
							);
							continue;
						}
						const freeHandled = await handleFreeImage(sock, custText, custJid, {
							log,
						});
						if (freeHandled) continue;
					}
					// Paid photo->look (kie i2i): metered against the tier's MONTHLY
					// quota. A quota-exhausted render is refused inside the handler.
					const handled = await maybeHandleImageGen(sock, msg, custJid, {
						log,
						albumWindowMs: deps.imageAlbumWindowMs,
						trySpend: (jid) => {
							const previous = customers.usage.get(jid);
							const r = trySpendMonthly(customers, jid);
							if (r.ok) {
								if (!saveCustomers(customersPath, customers)) {
									if (previous) customers.usage.set(jid, previous);
									else customers.usage.delete(jid);
									return { ok: false, reason: "limit" };
								}
								return { ok: true, remaining: r.remaining };
							}
							return { ok: false, reason: "limit" };
						},
						refund: (jid) => {
							refundMonthly(customers, jid);
							saveCustomers(customersPath, customers);
						},
						outboxDir,
					});
					if (handled) continue;
					// Registered customer sent neither a photo nor "/img": guide them
					// once per cooldown. Never run the agent for a customer.
					if (customerHelpDue(custJid))
						await safeSend(sock, custJid, { text: CUSTOMER_HELP });
					continue;
				}
			}
			const gate = shouldProcess(msg, allow);
			if (!gate.ok) {
				// Not allow-listed (or no text): log so a silently-dropped inbound
				// message is never invisible to the operator.
				const rawJid = msg.key.remoteJid ?? "?";
				if (!msg.key.fromMe) {
					log(`whatsapp-personal: dropped inbound from ${rawJid}: ${extractText(msg) ?? "(no text)"}`);
				}
				continue;
			}
			// A banned chat is fully ignored: no free image, no controls, no reply.
			if (ledger.banned.has(gate.jid!)) {
				log(`whatsapp-personal: banned chat message from ${gate.jid}: ${gate.text ?? "(no text)"}`);
				continue;
			}
			if (recordInbound(archive, msg, archiveLimit)) {
				saveArchive(archivePath, archive);
			}
			const freeHandled = gate.text && isFreeImgCmd(gate.text) && !freeImgAllowed(gate.jid!) ? true : await handleFreeImage(sock, gate.text, gate.jid!, {
				log,
			});
			if (freeHandled) continue;
			// A control command ("1"/"2"/"dur"/"basla"…) from any allowed chat
			// pauses/resumes the bot there, not just from the owner's own account.
			const ctrl = controlCommand(gate.text!);
			if (ctrl) {
				const jid = gate.jid!;
				// With replies off by default only the owner may turn them on, or
				// anyone in the chat could make the bot speak as the owner.
				if (ctrl === "resume" && replyOffByDefault) {
					log(`whatsapp-personal: resume from a contact ignored for ${jid} (replies are off by default)`);
					continue;
				}
				setReplies(jid, ctrl !== "pause");
				log(`whatsapp-personal: ${ctrl} for ${jid}`);
				continue;
			}
			if (!repliesOn(gate.jid!)) continue; // muted: model text only (image gen is above)
			await dispatchTurn(gate.jid!, gate.text!, gate.id!, true);
		}
	});

	// Deleted-message log: resolve each deleted key against the inbound
	// archive and append the surviving text. Unknown ids (daemon was offline
	// when the message arrived) are skipped silently.
	const handleDeleteKey = (key: WAMessageKey): void => {
		const rec = resolveDeleted(archive, key);
		if (!rec) return;
		if (!appendDeleted(deletesPath, rec)) {
			archive.set(archiveKey(rec.jid, rec.id), {
				jid: rec.jid,
				fromMe: rec.fromMe,
				text: rec.text,
				ts: Date.now(),
			});
			saveArchive(archivePath, archive);
			log(`whatsapp-personal: deleted message log failed (${rec.jid} ${rec.id})`);
			return;
		}
		saveArchive(archivePath, archive);
		log(`whatsapp-personal: deleted message logged (${rec.jid} ${rec.id})`);
	};
	// "Delete for me" sync across the owner's own devices.
	sock.ev.on("messages.delete", (u) => {
		const keys = Array.isArray(
			(u as { keys?: WAMessageKey[] }).keys,
		)
			? ((u as { keys?: WAMessageKey[] }).keys ?? [])
			: [];
		for (const key of keys) handleDeleteKey(key);
		const cleared = (u as { jid?: string; all?: boolean }).all
			? ((u as { jid?: string }).jid ?? "?")
			: null;
		if (cleared) log(`whatsapp-personal: chat cleared (${cleared})`);
	});
	// "Delete for everyone" (either side revokes): Baileys emits
	// messages.update with a REVOKE stub and the text already nulled.
	sock.ev.on("messages.update", (updates) => {
		for (const { key, update } of updates ?? []) {
			if (!update || !isRevokeUpdate(update)) continue;
			handleDeleteKey(key);
		}
	});

	// Kick off customer sync: one pull now (so a restart picks up cancellations
	// immediately), then on a short interval. The interval is unref'd so it
	// never keeps the process alive on its own.
	if (sync) {
		void runSync();
		// 10dk (karar 2026-07-24). Worker tarafi artik konsolide wa:all
		// anahtarindan TEK read yapiyor (nakata 8b897aa); eski 2dk'lik polling
		// KV list kotasini (1000/gun) tuketiyordu, list artik hic yok.
		const intervalMs = deps.syncIntervalMs ?? 600_000;
		if (nonNegativeInteger(intervalMs) && intervalMs > 0 && intervalMs <= 2_147_483_647) {
			const t = setInterval(() => void runSync(), intervalMs);
			(t as unknown as { unref?: () => void }).unref?.();
		}
	}

	return transport;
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
					console.error(`whatsapp-personal: pairing code ${code} (WhatsApp > Linked devices > Link with phone number)`);
				} catch (err) {
					asked = false;
					console.error(`whatsapp-personal: pairing code request failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			});
		}
		return { sock: sock as unknown as WASocket, saveCreds };
	};
}
