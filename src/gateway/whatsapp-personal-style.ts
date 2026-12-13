// Style-book persistence, voice-mimic primer construction, and message gating
// for the personal WhatsApp daemon.
import type {
	ProcessDecision,
	StyleBook,
	WAMessage,
} from "./whatsapp-personal-types.ts";
import { loadJsonBestEffort, saveJsonBestEffort } from "./whatsapp-util.ts";

// How many of the owner's own past messages (per chat) to keep as a style
// sample. Injected so the model mimics how the owner actually writes in THAT
// chat, on top of the static persona.
export const DEFAULT_HISTORY_LIMIT = 100;

// How many of the newest samples to inject on any single turn. The book keeps
// up to DEFAULT_HISTORY_LIMIT; the primer uses the freshest slice so replies
// track the owner's CURRENT voice without ballooning the prompt every turn.
export const PRIME_COUNT = 40;

/** Mizah izninin verilme olasiligi. Modele "rastgele komik ol" demek ise
 *  yaramaz (modeller rastgeleligi beceremez, ya her turda espri yapar ya hic),
 *  o yuzden zar KODDA atilir ve izin cumlesi prompt'a ya girer ya girmez. */
const MIZAH_OLASILIK = 0.3;

/** Pull plain text out of a WhatsApp message, or null if it carries none. */
export function extractText(msg: WAMessage): string | null {
	const m = msg.message;
	if (!m) return null;
	if (typeof m.conversation === "string" && m.conversation.trim()) {
		return m.conversation;
	}
	const ext = m.extendedTextMessage?.text;
	if (typeof ext === "string" && ext.trim()) return ext;
	return null;
}

/** Gate a message: not ours, sender allow-listed, has text and a stable id. */
export function shouldProcess(
	msg: WAMessage,
	allow: Set<string>,
): ProcessDecision {
	if (msg.key.fromMe) return { ok: false };
	const jid = msg.key.remoteJid ?? "";
	if (!jid || !allow.has(jid)) return { ok: false };
	const text = extractText(msg);
	if (!text) return { ok: false };
	const id = msg.key.id ?? "";
	if (!id) return { ok: false };
	return { ok: true, jid, text, id };
}

/** Record an owner-sent (fromMe) text into the style book, capped at limit.
 *  Returns true if it changed the book (so the caller can persist). */
export function recordSample(
	book: StyleBook,
	msg: WAMessage,
	limit: number,
): boolean {
	if (!msg.key.fromMe) return false;
	const jid = msg.key.remoteJid ?? "";
	if (!jid) return false;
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
			if (Array.isArray(arr)) {
				book.set(
					jid,
					arr.filter((s): s is string => typeof s === "string"),
				);
			}
		}
		return book;
	});
}

/** Persist the style book so learning survives restarts. Best-effort, 0600. */
export function saveBook(path: string, book: StyleBook): void {
	const obj: Record<string, string[]> = {};
	for (const [jid, arr] of book) obj[jid] = arr;
	saveJsonBestEffort(path, obj);
}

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
