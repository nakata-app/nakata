/**
 * WhatsApp image-generation bridge (MVP).
 *
 * When an allow-listed chat sends an IMAGE whose caption starts with a trigger
 * word ("imagine <prompt>"), this runs the image(s) through the Image Studio i2i
 * pipeline (upload → nano-banana render → download) and replies with the
 * generated image. An image WITHOUT a trigger caption is ignored, so normal
 * text handling continues untouched.
 *
 * ALBUMS: WhatsApp delivers a multi-photo album as SEPARATE imageMessages, and
 * the "imagine" caption rides on only ONE of them. So we can't render on the
 * first captioned image alone, the other references would be silently dropped
 * and the model invents whatever is missing (unrelated result). We debounce:
 * every owner image is buffered per chat for ALBUM_WINDOW_MS; when the window
 * closes we render ONCE with ALL buffered images as references, using the
 * prompt from whichever image carried the trigger. Single-image requests are
 * just a batch of one (they eat the window delay; that is the cost of not
 * splitting an album into N wrong generations).
 *
 * Scope note (deliberately minimal, "deneyelim" proof): gated by the daemon's
 * allowFrom list only. There is NO per-phone credit accounting yet, every
 * generation spends real KIE_API_KEY budget, so keep allowFrom to a trusted
 * test chat until a phone→credit layer exists. Personal-account (Baileys) send
 * at scale also risks a WhatsApp ban; this is for a single test group.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { join } from "node:path";
import {
	writeFile,
	mkdtemp,
	rm,
} from "node:fs/promises";
import {
	generate,
	uploadImage,
	apiKey,
	modelSpec,
	CreditsError,
	RenderFailedError,
} from "../image/studio.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { boundedText, exactChatJid, gatewayPath, hasControl, MAX_STATE_BYTES, nonNegativeInteger, personalJid, readGatewayBytes } from "./security.ts";
import { safeSend } from "./whatsapp-util.ts";

// Rate-limit the operator credits-exhausted alert so a burst of failing
// requests doesn't spam the owner's own chat once per message. Failures
// between alerts are counted so a long-running outage (e.g. overnight)
// is visible instead of looking like a single one-off blip.
const CREDIT_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
let lastCreditAlert = 0;
let failuresSinceAlert = 0;

async function alertOperator(sock: any, status: number): Promise<void> {
	failuresSinceAlert++;
	const now = Date.now();
	if (now - lastCreditAlert < CREDIT_ALERT_COOLDOWN_MS) return;
	lastCreditAlert = now;
	const count = failuresSinceAlert;
	failuresSinceAlert = 0;
	const selfJid = personalJid(sock.user?.id);
	if (!selfJid) return;
	const reason =
		status === 402
			? "credits may be exhausted"
			: "there may be an account or API key issue (401/403)";
	await safeSend(sock, selfJid, {
		text: `⚠️ kie.ai image generation error (HTTP ${status}): ${reason}. ${count} requests have failed since the last alert; errors are still being returned.`,
	});
}

// Caption must START with one of these (case-insensitive) to be treated as a
// generation request. A bare trigger uses a sensible default prompt.
const TRIGGERS = ["imagine", "/imagine"];

// How long to keep collecting owner images before rendering. Album photos
// arrive within ~1-2s of each other, but the "imagine ..." prompt is often
// typed as a SEPARATE message after the images land (switching to the
// keyboard takes longer than a few seconds), so the window has to cover
// that too. A batch with no trigger by the time it closes is dropped
// (never generates refs-less), so a long window only risks merging an
// unrelated later "imagine" into stale photos, low risk on a trusted chat.
export const ALBUM_WINDOW_MS = 90_000;

// nano-banana-pro accepts at most 8 reference images.
const MAX_REFS = modelSpec("nakata-pro").maxImages;

export interface ImageGenDeps {
	log: (message: string) => void;
	/** Override the album debounce in tests. Production keeps the 90s window. */
	albumWindowMs?: number;
	/** Paid-render credit gate (whatsapp-credits). Called once per RENDER (not
	 *  per buffered image), right before the kie call, so an album still costs
	 *  one credit. Absent → unlimited (old MVP behavior, used by tests). */
	trySpend?: (jid: string) => import("./whatsapp-credits.ts").SpendResult;
	/** Give the spent credit back ONLY when kie.ai was not billed: an upload
	 *  failure before the task, a CreditsError (createTask rejected), or a
	 *  RenderFailedError (kie accepted the task but the render came back
	 *  state=fail, which kie does not bill). A timeout or a post-success
	 *  delivery failure is NOT refunded (image may exist, budget spent).
	 *  Absent → no refund (owner MVP / tests). */
	refund?: (jid: string) => void;
	/** Outbox directory for deferred delivery. When set, a failed safeSend
	 *  writes the image as an outbox job so the daemon delivers it after
	 *  reconnecting. Absent → failed sends are lost (old behavior). */
	outboxDir?: string;
}

export function resolveAlbumWindowMs(deps: ImageGenDeps): number {
	const window = deps.albumWindowMs ?? ALBUM_WINDOW_MS;
	if (!nonNegativeInteger(window) || window === 0 || window > ALBUM_WINDOW_MS) throw new Error("invalid image album window");
	return window;
}

/** If the caption starts with a trigger, return the remaining prompt text
 *  (possibly empty for a bare trigger); otherwise null (not a gen request). */
export function parseImageCaption(
	caption: string | null | undefined,
): string | null {
	if (!caption || !boundedText(caption)) return null;
	const trimmed = caption.trim();
	const lower = trimmed.toLowerCase();
	for (const t of TRIGGERS) {
		if (lower === t) return "";
		if (lower.startsWith(`${t} `)) return trimmed.slice(t.length).trim();
	}
	return null;
}

/** Wrap the user's prompt so the reference image(s) win. nano-banana-pro treats
 *  words as generation and a reference only as a soft appearance hint, so a
 *  descriptive prompt drifts away from what the user dropped. Prepending an
 *  explicit preserve-the-reference clause makes identity/outfit/product hold. */
export function lockToReference(userPrompt: string, refCount: number): string {
	const subject = refCount > 1 ? "people and objects" : "person or object";
	const lock =
		`Use the ${refCount} supplied reference image${refCount > 1 ? "s" : ""} as the ground truth. ` +
		`Keep the ${subject} from the reference EXACTLY as shown, same identity, face, body, ` +
		`outfit and product, unchanged. Do not invent or replace anyone. Apply ONLY this change:`;
	const change =
		userPrompt.trim() ||
		"professional studio lighting, high detail, keep everything else identical";
	return `${lock} ${change}`;
}

// ── album debounce state ─────────────────────────────────────────────────────
interface Batch {
	msgs: any[];
	prompt: string | null; // set once a trigger is seen (image caption OR text)
	timer: ReturnType<typeof setTimeout> | null;
	sock: any;
	jid: string;
	deps: ImageGenDeps;
}
const batches = new Map<string, Batch>();

/** Handle an incoming owner message that belongs to an image-gen request.
 *
 *  On some WhatsApp clients the photo and its "imagine …" caption arrive as TWO
 *  SEPARATE messages (an imageMessage with an empty caption, then an
 *  extendedTextMessage). So we accept BOTH: images are buffered, and a trigger
 *  text sets the batch prompt. Whichever arrives first opens the batch; the
 *  render fires ALBUM_WINDOW_MS after the last piece. Returns true when the
 *  message was ours (image, or a trigger text) so the caller skips learning. */
export async function maybeHandleImageGen(
	sock: any,
	msg: any,
	jid: string,
	deps: ImageGenDeps,
): Promise<boolean> {
	if (!exactChatJid(jid) || (msg?.key?.remoteJid !== undefined && msg.key.remoteJid !== jid)) return false;
	const image = extractImage(msg);
	if (image && ((image.caption != null && !boundedText(image.caption)) || !validAttachmentLength(image.fileLength))) return true;
	const textPrompt = image ? null : parseImageCaption(extractText(msg));
	// Not an image and not a trigger text → not ours, let normal handling run.
	if (!image && textPrompt === null) return false;

	// No timer in the initializer: the old code scheduled one here AND
	// unconditionally rescheduled below, leaking the first timer (never
	// cleared), on a new batch, both fired ~ALBUM_WINDOW_MS later and
	// flushBatch ran twice (harmless only because it self-guards via
	// batches.delete, but still two wasted renders' worth of timer churn).
	const existing = batches.get(jid);
	if (!existing && !image) return false;
	if (!existing && batches.size >= 100) return true;
	const batch: Batch = existing ?? {
		msgs: [],
		prompt: null,
		sock,
		jid,
		deps,
		timer: null,
	};
	if (!existing) batches.set(jid, batch);
	else if (batch.timer) clearTimeout(batch.timer);

	if (image) {
		const cap = parseImageCaption(image.caption);
		if (batch.msgs.length < MAX_REFS) batch.msgs.push(msg);
		if (batch.prompt === null && cap !== null) batch.prompt = cap;
		deps.log(
			cap === null
				? `whatsapp-image: image buffered from ${jid} (no trigger, awaiting "imagine…")`
				: `whatsapp-image: image buffered from ${jid} (caption: ${cap.slice(0, 40)})`,
		);
		batch.timer = setTimeout(
			() => void flushBatch(jid),
			resolveAlbumWindowMs(deps),
		);
		return true;
	}
	// Trigger text ("imagine …") without existing images: not an i2i request,
	// let the caller handle it as a normal text message (dispatchTurn).
	if (textPrompt !== null && batch.msgs.length === 0) return false;
	if (textPrompt !== null) {
		batch.prompt = textPrompt;
		deps.log(
			`whatsapp-image: trigger text for ${jid} (prompt: ${textPrompt.slice(0, 40)})`,
		);
	}
	batch.timer = setTimeout(
		() => void flushBatch(jid),
		resolveAlbumWindowMs(deps),
	);
	return true;
}

export function validAttachmentLength(value: unknown): boolean {
 if (value == null) return true; // old clients omit length; actual stream is always bounded
 if (typeof value === "number") return nonNegativeInteger(value) && value > 0 && value <= MAX_STATE_BYTES;
 if (typeof value === "bigint") return value > 0n && value <= BigInt(MAX_STATE_BYTES);
 if (typeof value === "string") return !hasControl(value) && /^[1-9][0-9]{0,7}$/.test(value) && Number(value) <= MAX_STATE_BYTES;
 // Protobuf Long wire representation; do not call arbitrary toString methods.
 if (typeof value === "object") {
  const row = value as Record<string, unknown>;
  return row.high === 0 && typeof row.unsigned === "boolean" &&
   nonNegativeInteger(row.low) && row.low > 0 && row.low <= MAX_STATE_BYTES;
 }
 return false;
}

export async function readBoundedMediaStream(stream: Readable, signal: AbortSignal): Promise<Buffer> {
 const chunks: Buffer[] = [];
 let total = 0;
 const abort = () => stream.destroy(new Error("media download timeout"));
 signal.addEventListener("abort", abort, { once: true });
 try {
  if (signal.aborted) throw new Error("media download timeout");
  for await (const chunk of stream) {
   if (!(chunk instanceof Uint8Array)) throw new Error("invalid media chunk");
   total += chunk.byteLength;
   if (total > MAX_STATE_BYTES) throw new Error("oversized image attachment");
   chunks.push(Buffer.from(chunk));
  }
  if (total === 0) throw new Error("empty image attachment");
  return Buffer.concat(chunks, total);
 } finally {
  signal.removeEventListener("abort", abort);
  stream.destroy();
 }
}

function extractImage(msg: any): any {
	return (
		msg?.message?.imageMessage ??
		msg?.message?.viewOnceMessage?.message?.imageMessage ??
		msg?.message?.viewOnceMessageV2?.message?.imageMessage ??
		null
	);
}

function extractText(msg: any): string {
	const m = msg?.message;
	return m?.conversation ?? m?.extendedTextMessage?.text ?? "";
}

/** Fire once the album window closes: if any buffered image carried a trigger
 *  caption, render ALL of them together; otherwise the images were plain photos
 *  with no gen intent, so drop them. */
async function flushBatch(jid: string): Promise<void> {
	const batch = batches.get(jid);
	if (!batch) return;
	batches.delete(jid);
	const { sock, deps, msgs, prompt } = batch;

	if (prompt === null) {
		deps.log(
			`whatsapp-image: batch for ${jid} had no trigger, dropped (${msgs.length} img)`,
		);
		return; // photos with no "imagine" → not a gen request
	}
	if (msgs.length === 0) {
		deps.log(`whatsapp-image: trigger for ${jid} but no image, dropped`);
		return; // "imagine …" text with no photo → nothing to render
	}
	deps.log(`whatsapp-image: rendering ${msgs.length} ref(s) for ${jid}`);

	const key = apiKey();
	if (!key) {
		deps.log("whatsapp-image: studio credentials not set, cannot generate");
		await safeSend(sock, jid, {
			text: "⚠️ Image generation is not configured.",
		});
		return;
	}

	// Spend BEFORE the kie call so the quota gate refuses an over-limit chat
	// before any work happens. If the render then fails to reach the user, the
	// credit is REFUNDED below (deps.refund): kie does not bill a failed render,
	// so a customer must never lose a paid credit for one.
	if (deps.trySpend) {
		const spend = deps.trySpend(jid);
		if (!spend.ok) {
			deps.log(`whatsapp-image: spend refused for ${jid} (${spend.reason})`);
			if (spend.reason === "limit") {
				await safeSend(sock, jid, {
					text: "⛔ Your daily image limit has been reached. Try again tomorrow.",
				});
			}
			// banned → silent drop, a banned chat gets no replies at all
			return;
		}
		deps.log(
			`whatsapp-image: credit spent for ${jid} (${spend.remaining} left today)`,
		);
	}

	const n = msgs.length;
	const dir = await mkdtemp(join(tmpdir(), "svelka-wa-i2i-"));

	// PHASE 1, download + upload references. This is BEFORE kie.ai does any
	// billable work, so a failure here means kie was never charged → REFUND.
	let urls: string[];
	try {
		await safeSend(sock, jid, {
			text:
				n > 1
					? `⏳ Generating image with ${n} references…`
					: "⏳ Generating image…",
		});
		const baileys = await import("@whiskeysockets/baileys");
		// download + upload every buffered image IN PARALLEL (order preserved by
		// index), so an N-photo album doesn't pay N sequential upload round-trips.
		const settled = await Promise.allSettled(
			msgs.map(async (m, i) => {
				const signal = AbortSignal.timeout(30_000);
				const stream = await baileys.downloadMediaMessage(
					m, "stream", { options: { signal } },
					{ logger: console as any, reuploadRequest: sock.updateMediaMessage },
				);
				const buf = await readBoundedMediaStream(stream, signal);
				const inPath = join(dir, "in-" + i + ".jpg");
				await writeFile(inPath, buf, { flag: "wx", mode: 0o600 });
				return uploadImage(inPath, key);
			}),
		);
		urls = settled.map((entry) => {
			if (entry.status === "rejected") throw entry.reason;
			return entry.value;
		});
	} catch (err) {
		// Upload/network failure: kie.ai never received a task, so it charged
		// nothing → give the credit back.
		deps.refund?.(jid);
		const m = err instanceof Error ? err.message : String(err);
		deps.log(
			`whatsapp-image: upload failed for ${jid}: ${m} (credit refunded, kie not charged)`,
		);
		await safeSend(sock, jid, {
			text: "❌ Image generation failed. Try again.",
		});
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		return;
	}

	// PHASE 2, the kie.ai render + delivery. Once the task is created kie may
	// have charged, so DO NOT refund here, except CreditsError, which means
	// createTask itself was rejected (401/402/403), so no task ran and no
	// charge happened → REFUND.
	try {
		const finalPrompt = lockToReference(prompt, urls.length);
		const result = await generate({
			model: "nakata-pro",
			mode: "i2i",
			prompt: finalPrompt,
			imageUrls: urls,
			aspect: "3:4",
			resolution: "4K",
			key,
			outDir: dir,
			open: false,
			outputFormat: "jpg",
		});

		// send the result as a DOCUMENT so WhatsApp does NOT recompress it, the
		// full 4K quality reaches the recipient (photo sends downscale to ~1600px).
		// Tradeoff: no inline preview, the recipient taps to open the file.
		const outBuf = readGatewayBytes(result.path, MAX_STATE_BYTES).bytes;
		if (!outBuf.length) throw new Error("empty image output");
		const sent = await safeSend(sock, jid, {
			document: outBuf,
			mimetype: "image/jpeg",
			fileName: "imagine-4k.jpg",
			caption: "✅ Image generated (4K)",
		});
		if (sent) {
			deps.log(
				`whatsapp-image: generated for ${jid} (${urls.length} ref, prompt: ${prompt.slice(0, 60)})`,
			);
		} else if (deps.outboxDir) {
			// safeSend exhausted retries (Baileys connection lost during render).
			// Stash the image as an outbox job so the daemon delivers it after
			// reconnecting, instead of losing it (kie already charged).
			try {
				const stamp = randomBytes(16).toString("hex");
				const outbox = gatewayPath(deps.outboxDir);
				const dest = gatewayPath(join(outbox, "img-" + stamp + ".jpg"));
				await writeFile(dest, outBuf, { flag: "wx", mode: 0o600 });
				const job = { jid, path: dest, caption: "✅ Image generated (4K)" };
				atomicWriteFile(gatewayPath(join(outbox, "img-" + stamp + ".json")), JSON.stringify(job));
				deps.log(
					`whatsapp-image: delivery failed, queued to outbox for ${jid} (${urls.length} ref)`,
				);
			} catch {
				deps.log(
					`whatsapp-image: delivery failed AND outbox write failed for ${jid}, image lost (${urls.length} ref)`,
				);
			}
		} else {
			deps.log(
				`whatsapp-image: generated but delivery FAILED for ${jid}, NOT refunded (kie charged) (${urls.length} ref)`,
			);
		}
	} catch (err) {
		const m = err instanceof Error ? err.message : String(err);
		if (err instanceof CreditsError) {
			// createTask rejected before any render: no task, no charge → refund.
			deps.refund?.(jid);
			deps.log(
				`whatsapp-image: createTask rejected for ${jid}: ${m} (credit refunded, kie not charged)`,
			);
			await safeSend(sock, jid, {
				text: "⏳ Image generation is temporarily unavailable. Try again shortly.",
			});
			await alertOperator(sock, err.status);
			return;
		}
		if (err instanceof RenderFailedError) {
			// kie accepted the task but the render itself failed (state=fail): kie
			// does not bill a failed render → refund so the customer keeps the credit.
			deps.refund?.(jid);
			deps.log(
				`whatsapp-image: render returned fail for ${jid}: ${m} (credit refunded, kie not billed)`,
			);
			await safeSend(sock, jid, {
				text: "❌ Image generation failed (your credit was restored). Try again.",
			});
			return;
		}
		// Timeout or post-success download failure: the image may have been
		// produced and kie charged → do NOT refund.
		deps.log(
			`whatsapp-image: render failed after task for ${jid}: ${m} (NOT refunded, kie may have charged)`,
		);
		await safeSend(sock, jid, {
			text: "❌ Image generation failed. Try again.",
		});
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
