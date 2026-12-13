// Shared structural types for the personal WhatsApp daemon so helper modules
// stay decoupled from Baileys' concrete types and free of circular imports.
import type { maybeHandleFreeImage } from "./whatsapp-free-image.ts";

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
	sendMessage(jid: string, content: unknown): Promise<unknown>;
}

// Per-chat rolling buffer of the owner's own outbound texts, newest kept.
export type StyleBook = Map<string, string[]>;

export interface ArchivedInbound {
	jid: string;
	fromMe: boolean;
	text: string;
	ts: number;
}

export type InboundArchive = Map<string, ArchivedInbound>;

export interface DeletedRecord {
	ts: string;
	jid: string;
	id: string;
	fromMe: boolean;
	text: string;
}

export interface ProcessDecision {
	ok: boolean;
	jid?: string;
	text?: string;
	id?: string;
}

export interface OutboxJob {
	jid: string;
	/** Media path. Omit for a plain-text job (text is then required). */
	path?: string;
	caption?: string;
	/** Plain-text job: no media, just a message. Ignored if path is set. */
	text?: string;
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
