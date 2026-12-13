import { boundedText, exactChatJid, MAX_STATE_BYTES, nonNegativeInteger, readGatewayBytes } from "./security.ts";
import { extname } from "node:path";
import type { AspectRatio } from "../image/studio.ts";
import { generateFreeFlux } from "../image/flux-free.ts";
import { safeSend } from "./whatsapp-util.ts";

export const FREE_IMAGE_HOURLY_CAP = 30;
const MAX_RATE_IDENTITIES = 10000;
export type ImageQuotaWindow = Map<string, { hour: number; used: number }>;

/** Refuse invalid windows, clock rollback, and new identities when the map is full. */
export function takeHourlyQuota(
 windows: ImageQuotaWindow,
 jid: string,
 now: number = Date.now(),
 cap: number = FREE_IMAGE_HOURLY_CAP,
): boolean {
 if (!exactChatJid(jid) || !nonNegativeInteger(now) || !nonNegativeInteger(cap) || cap === 0) return false;
 const hour = Math.floor(now / 3_600_000);
 const prior = windows.get(jid);
 if (prior && (!nonNegativeInteger(prior.hour) || !nonNegativeInteger(prior.used) || prior.hour > hour)) return false;
 if (!prior && windows.size >= MAX_RATE_IDENTITIES) {
  for (const [key, entry] of windows) {
   if (nonNegativeInteger(entry.hour) && entry.hour < hour && nonNegativeInteger(entry.used)) windows.delete(key);
  }
  if (windows.size >= MAX_RATE_IDENTITIES) return false;
 }
 const used = prior?.hour === hour ? prior.used : 0;
 if (used >= cap) return false;
 windows.set(jid, { hour, used: used + 1 });
 return true;
}

export interface WhatsAppFreeImageDeps {
	log: (message: string) => void;
	generate?: typeof generateFreeFlux;
	read?: (path: string) => Promise<Buffer>;
}

/** Parse `/img <prompt>`. Returns null for every other message. */
export function parseFreeImageCommand(text: string | null | undefined): string | null {
	if (!text || !boundedText(text)) return null;
	const trimmed = text.trim();
	if (!/^\/img(?:\s|$)/i.test(trimmed)) return null;
	return trimmed.slice(4).trim();
}

/** Generate an image with the free bridge and send it back to the same WhatsApp chat. */
export async function maybeHandleFreeImage(
	sock: { sendMessage(jid: string, content: unknown): Promise<unknown> },
	text: string | null | undefined,
	jid: string,
	deps: WhatsAppFreeImageDeps,
): Promise<boolean> {
	const prompt = parseFreeImageCommand(text);
	if (prompt === null || !exactChatJid(jid)) return false;

	if (prompt.length < 3) {
		await safeSend(sock, jid, { text: "Usage: /img <image description>" });
		return true;
	}

	// Honor an explicit aspect ratio the user typed in the prompt (e.g. "16:9",
	// "3:4"); default to 3:4 when none is given. The token is stripped so it is
	// not rendered into the image.
	const ASPECT_RE = /\b(3:4|4:3|16:9|9:16)\b/g;
	const aspectMatch = prompt.match(ASPECT_RE);
	const aspect: AspectRatio = (aspectMatch?.[0] as AspectRatio) ?? "3:4";
	const cleanPrompt = prompt.replace(ASPECT_RE, "").trim();
	if (cleanPrompt.length < 3) {
		await safeSend(sock, jid, { text: "Usage: /img <image description>" });
		return true;
	}

	try {
		await safeSend(sock, jid, { text: "⏳ Generating image…" });
		const generate = deps.generate ?? generateFreeFlux;
		const result = await generate({
			prompt: cleanPrompt,
			aspect,
			resolution: "1K",
			open: false,
		});
		const load = deps.read ?? (async (path: string) => readGatewayBytes(path, MAX_STATE_BYTES).bytes);
		const image = await load(result.path);
		if (!Buffer.isBuffer(image) || image.length === 0 || image.length > MAX_STATE_BYTES) throw new Error("invalid image size");
		const ext = extname(result.path).toLowerCase();
		const mimetype = ext === ".png" ? "image/png" : "image/jpeg";
		await safeSend(sock, jid, {
			image,
			mimetype,
			caption: "✅ Image generated",
		});
		deps.log(`whatsapp-free-image: generated for ${jid} (prompt: ${cleanPrompt.slice(0, 60)})`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deps.log(`whatsapp-free-image: failed for ${jid}: ${message}`);
		await safeSend(sock, jid, { text: `❌ Image generation failed: ${message}` });
	}
	return true;
}
