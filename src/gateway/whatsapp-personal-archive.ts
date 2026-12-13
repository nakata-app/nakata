// Deleted-message archive (text only) and revoke event listeners for the
// personal WhatsApp daemon.
import { writeFileSync } from "node:fs";
import { extractText } from "./whatsapp-personal-style.ts";
import type {
	ArchivedInbound,
	DeletedRecord,
	InboundArchive,
	WAMessage,
	WAMessageKey,
	WASocket,
} from "./whatsapp-personal-types.ts";
import { loadJsonBestEffort, saveJsonBestEffort } from "./whatsapp-util.ts";

// Upper bound on archived texts (global, not per chat) and on a single text,
// so a busy group cannot grow the archive file without limit.
export const DEFAULT_ARCHIVE_LIMIT = 2000;
const ARCHIVE_TEXT_CAP = 4000;

// Baileys WAMessageStubType.REVOKE, verified at runtime against the bundled
// Baileys copy. A "delete for everyone" arrives as messages.update carrying
// this stub (the text is already nulled), NOT as messages.delete (which only
// mirrors delete-for-me sync across the owner's own devices).
const REVOKE_STUB_TYPE = 1;

export function archiveKey(jid: string, id: string): string {
	return `${jid}\n${id}`;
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
	if (!id || !jid) return false;
	const text = extractText(msg);
	if (!text) return false;
	const key = archiveKey(jid, id);
	archive.delete(key); // re-insertion marks it newest for eviction order
	archive.set(key, {
		jid,
		fromMe: msg.key.fromMe ?? false,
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
				typeof e.jid !== "string" ||
				typeof e.text !== "string" ||
				typeof e.ts !== "number"
			) {
				continue;
			}
			archive.set(key, {
				jid: e.jid,
				fromMe: e.fromMe === true,
				text: e.text,
				ts: e.ts,
			});
		}
		return archive;
	});
}

/** Persist the inbound archive so delete-resolution survives restarts. */
export function saveArchive(path: string, archive: InboundArchive): void {
	const obj: Record<string, ArchivedInbound> = {};
	for (const [key, entry] of archive) obj[key] = entry;
	saveJsonBestEffort(path, obj);
}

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
	if (!id || !jid) return null;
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

/** Append one deleted-message line (JSONL). Returns whether it reached disk. */
export function appendDeleted(path: string, rec: DeletedRecord): boolean {
	try {
		writeFileSync(path, `${JSON.stringify(rec)}\n`, {
			flag: "a",
			mode: 0o600,
		});
		return true;
	} catch {
		return false;
	}
}

/** Attach delete-for-me and delete-for-everyone listeners to the Baileys socket. */
export function attachDeleteLoggers(
	sock: WASocket,
	archive: InboundArchive,
	archivePath: string,
	deletesPath: string,
	log: (message: string) => void,
): void {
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
			log(
				`whatsapp-personal: deleted message log failed (${rec.jid} ${rec.id})`,
			);
			return;
		}
		saveArchive(archivePath, archive);
		log(`whatsapp-personal: deleted message logged (${rec.jid} ${rec.id})`);
	};
	// "Delete for me" sync across the owner's own devices.
	sock.ev.on("messages.delete", (u) => {
		const keys = Array.isArray((u as { keys?: WAMessageKey[] }).keys)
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
}
