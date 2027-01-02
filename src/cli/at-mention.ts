// @-file mention expansion. Lets a user reference a file
// inline with "@path/to/file"; the file's contents are attached to the prompt
// so the model can see them without issuing a separate Read call. This runs at
// the CLI boundary (headless + TUI) BEFORE the prompt reaches runQuery: the
// engine is untouched.
//
// Matching is deliberately conservative so it never fires on email addresses
// (the "@" must start the string or follow whitespace, so the "@" in
// "user@host.com" is skipped) and never throws on a missing, binary, huge, or
// unreadable file: each such case is skipped or capped, never fatal.
//
// Image files (png/jpeg/jpg/webp/gif/bmp) are detected by extension and
// returned as base64-encoded ImageContent objects rather than text blocks.
// The caller (TUI) accumulates them into UserMessage.images.

import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import type { ImageContent, UserMessage } from "../types/core.ts";

/**
 * Image attached in the TUI with filesystem + pixel metadata.
 * Matches the "markdown info" panel: Format, Dimensions, Size, Path.
 * Wire payload to the model is still ImageContent (mediaType + data only).
 */
export type AttachedImage = ImageContent & {
	name: string;
	/** Absolute filesystem path when known (drop / @mention). */
	path?: string;
	width?: number;
	height?: number;
	sizeBytes?: number;
};

/** Max bytes attached per referenced file; the head is kept beyond this. */
const PER_FILE_CAP = 64 * 1024;
/** Max total bytes attached across all mentions in one prompt. */
const TOTAL_CAP = 256 * 1024;
/** Max number of distinct files attached. */
const MAX_FILES = 20;

/** Image extensions mapped to their MIME type. */
const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};

/** Video extensions mapped to their MIME type. Videos are NOT sent to the model
 *  as pixels (it can't view them); they are attached as a numbered path
 *  reference with metadata so the agent's tools (ffmpeg/ffprobe) can act on the
 *  file the user dropped. */
const VIDEO_MIME: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
	".m4v": "video/x-m4v",
};

/** A dropped video, referenced by path (not embedded). Meta is best-effort via
 *  ffprobe; missing fields never block attach. */
export interface VideoRef {
	name: string;
	/** Absolute path on disk. */
	path: string;
	mediaType: string;
	sizeBytes: number;
	/** Duration in seconds, if ffprobe resolved it. */
	durationSec?: number;
	/** Pixel size of the first video stream. */
	width?: number;
	height?: number;
	/** Video codec (h264, hevc, vp9, …). */
	codec?: string;
	/** Container short name (mp4, mov, matroska, …). */
	container?: string;
}

/** Best-effort video meta via ffprobe (duration, size, codec, container). */
function probeVideoMeta(absPath: string): {
	durationSec?: number;
	width?: number;
	height?: number;
	codec?: string;
	container?: string;
} {
	try {
		const r = spawnSync(
			"ffprobe",
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=codec_name,width,height:format=duration,format_name",
				"-of",
				"json",
				absPath,
			],
			{ encoding: "utf8", timeout: 5000 },
		);
		if (r.status !== 0 || !r.stdout) return {};
		const j = JSON.parse(r.stdout) as {
			streams?: { codec_name?: string; width?: number; height?: number }[];
			format?: { duration?: string; format_name?: string };
		};
		const stream = j.streams?.[0];
		const dur = j.format?.duration
			? Number.parseFloat(j.format.duration)
			: undefined;
		const container = j.format?.format_name?.split(",")[0]?.trim();
		return {
			durationSec:
				dur != null && Number.isFinite(dur) && dur > 0 ? dur : undefined,
			width: stream?.width && stream.width > 0 ? stream.width : undefined,
			height: stream?.height && stream.height > 0 ? stream.height : undefined,
			codec: stream?.codec_name || undefined,
			container: container || undefined,
		};
	} catch {
		return {};
	}
}

/** Format duration for attachment cards: 5s, 1m 03s, 1h 02m. */
export function formatDurationSec(sec: number): string {
	if (!(sec > 0) || !Number.isFinite(sec)) return "?";
	const s = Math.round(sec);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const r = s % 60;
	if (m < 60) return r > 0 ? `${m}m ${String(r).padStart(2, "0")}s` : `${m}m`;
	const h = Math.floor(m / 60);
	const rm = m % 60;
	return rm > 0 ? `${h}h ${String(rm).padStart(2, "0")}m` : `${h}h`;
}

/** MIME / container → short format label (video/mp4 → MP4). */
export function formatLabelFromVideo(
	mediaType: string,
	container?: string,
): string {
	if (container) {
		const c = container.toLowerCase();
		if (c === "mov" || c === "qt") return "MOV";
		if (c.includes("mp4")) return "MP4";
		if (c.includes("webm")) return "WEBM";
		if (c.includes("matroska") || c === "mkv") return "MKV";
		if (c.includes("avi")) return "AVI";
		return container.split(",")[0]!.toUpperCase();
	}
	const sub = mediaType.replace(/^video\//, "").toLowerCase();
	if (sub === "quicktime") return "MOV";
	if (sub === "x-matroska") return "MKV";
	if (sub === "x-msvideo") return "AVI";
	if (sub === "x-m4v") return "M4V";
	return sub.toUpperCase() || "VIDEO";
}

/** markdown info block for a video attachment. */
export function videoMarkdownInfo(v: VideoRef): string {
	const lines: string[] = [];
	const fmt = formatLabelFromVideo(v.mediaType, v.container);
	lines.push(`Format: ${fmt}`);
	if (v.width != null && v.height != null) {
		lines.push(`Dimensions: ${v.width} x ${v.height}`);
	}
	if (v.durationSec != null) {
		lines.push(`Duration: ${formatDurationSec(v.durationSec)}`);
	}
	if (v.codec) {
		lines.push(`Codec: ${v.codec}`);
	}
	lines.push(`Size: ${formatByteSize(v.sizeBytes)}`);
	lines.push(`Path: ${v.path}`);
	return lines.join("\n");
}

/**
 * Slice a UTF-8 buffer to at most `max` bytes WITHOUT splitting a multibyte
 * character: if byte `max` lands inside a sequence, back off to the preceding
 * lead byte so the decode never emits a U+FFFD replacement char at the cut.
 */
function safeUtf8Slice(buf: Buffer, max: number): Buffer {
	if (buf.length <= max) return buf;
	let end = max;
	// A UTF-8 continuation byte is 10xxxxxx (0x80-0xBF); step back off one.
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end);
}

// "@" at string start or after whitespace, then a path-ish token. Trailing
// sentence punctuation is trimmed separately (a real filename rarely ends in
// .,;:!? -- but a sentence like "see @a.ts." commonly does).
const MENTION_RE = /(^|\s)@([A-Za-z0-9._~\-/]+)/g;

export interface AtMentionResult {
	/** The prompt with a "# Referenced files" section appended (or unchanged). */
	text: string;
	/** Paths that were resolved and attached (for diagnostics / live narration). */
	attached: string[];
	/** Image files resolved from @-mentions, base64-encoded (no data: prefix). */
	images: AttachedImage[];
	/** Paths that were @-mentioned but could not be read (for error reporting). */
	errors: string[];
}

/**
 * Build a UserMessage from prompt text + the images resolved by expandAtMentions,
 * stripping the internal `name` field (a diagnostics-only label) so only the wire
 * shape ImageContent ({ mediaType, data }) reaches the provider. Images are
 * omitted entirely when empty, so a text-only turn stays text-only.
 */
export function buildUserMessage(
	content: string,
	images?: (ImageContent & { name?: string })[],
): UserMessage {
	const clean = (images ?? []).map(({ mediaType, data }) => ({ mediaType, data }));
	return {
		type: "user",
		content,
		...(clean.length > 0 ? { images: clean } : {}),
	};
}

/**
 * Detect image files dropped into the prompt WITHOUT an @-mention. When a file
 * is dragged onto the terminal it pastes an absolute path, not "@path":
 * Terminal.app single-quotes it ('/Users/x/My Photo.png'), iTerm2 backslash-
 * escapes spaces (/Users/x/My\ Photo.png), and some emit a file:// URL. This
 * pulls out any such path that points at a real image on disk, returns it as
 * base64 ImageContent, and replaces the raw path token in the text with a
 * "[Image #n]" placeholder so the model can reference it by number.
 * Conservative on purpose: only ABSOLUTE (or ~) paths with an image extension
 * that ACTUALLY EXIST are taken, so a path typed inside a normal sentence is
 * left untouched. `firstIndex` seeds the placeholder numbering so a second
 * paste continues from the images already attached ([Image #2], ...).
 */
function readFileUpToBytes(
	abs: string,
	maxBytes: number,
): { buf: Buffer; tooLarge: boolean; bytesRead: number } {
	const fd = openSync(abs, "r");
	try {
		const want = maxBytes + 1;
		const tmp = Buffer.allocUnsafe(want);
		let size = 0;
		while (size < want) {
			const n = readSync(fd, tmp, size, want - size, null);
			if (n === 0) break;
			size += n;
		}
		if (size > maxBytes) {
			return { buf: Buffer.alloc(0), tooLarge: true, bytesRead: size };
		}
		return { buf: tmp.subarray(0, size), tooLarge: false, bytesRead: size };
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* already closed */
		}
	}
}

export function extractDroppedImages(
	prompt: string,
	cwd: string,
	firstIndex = 1,
): {
	text: string;
	images: AttachedImage[];
	videos: VideoRef[];
	errors: string[];
} {
	const images: AttachedImage[] = [];
	const videos: VideoRef[] = [];
	const errors: string[] = [];
	const seen = new Set<string>();
	let text = prompt;

	// Candidate raw tokens, widest match first so a quoted path is consumed whole
	// before the bare-path pass can grab a fragment of it.
	//  1) single/double quoted: '...'  "..."   (captures spaces inside)
	//  2) file:// URL up to whitespace/quote
	//  3) UNQUOTED path with plain spaces ending in an image extension
	//     (Alacritty pastes "/Users/x/Shot 2026.png" with no quoting at all;
	//     safe because only stat-verified files are taken)
	//  4) backslash-escaped or bare absolute/~ path up to an UNescaped space
	const PATTERNS: RegExp[] = [
		/'((?:~|\/)[^']+)'/g,
		/"((?:~|\/)[^"]+)"/g,
		/\bfile:\/\/(\S+)/g,
		/(?:^|\s)((?:~|\/)[^'"\n]+?\.(?:png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|avi|m4v))(?=\s|$)/gi,
		/(?:^|\s)((?:~|\/)(?:\\.|[^\s'"])+)/g,
	];

	for (const re of PATTERNS) {
		for (const m of [...text.matchAll(re)]) {
			const rawToken = m[0];
			let candidate = m[1];
			if (re.source.startsWith("\\bfile")) {
				// file:// URL: percent-decode, drop a leading host slash if present.
				try { candidate = decodeURIComponent(candidate); } catch { /* keep raw */ }
			}
			// Undo shell-style backslash escapes (iTerm2: "\ " -> " ").
			candidate = candidate.replace(/\\(.)/g, "$1");
			const ext = extname(candidate).toLowerCase();
			const mimeType = IMAGE_MIME[ext];
			const videoMime = VIDEO_MIME[ext];
			if (!mimeType && !videoMime) continue;
			const abs = resolvePath(cwd, candidate);
			if (seen.has(abs)) continue;
			let st: ReturnType<typeof statSync>;
			try { st = statSync(abs); } catch { continue; }
			if (!st.isFile()) continue;
			seen.add(abs);
			if (videoMime) {
				// Video: reference by path with metadata; never embed the bytes
				// (the model can't view video, and a clip would blow the payload).
				const meta = probeVideoMeta(abs);
				videos.push({
					name: candidate.split("/").pop() ?? candidate,
					path: abs,
					mediaType: videoMime,
					sizeBytes: st.size,
					durationSec: meta.durationSec,
					width: meta.width,
					height: meta.height,
					codec: meta.codec,
					container: meta.container,
				});
				const lead = /^\s/.test(rawToken) ? " " : "";
				const placeholder = `${lead}[Video #${videos.length}]`;
				text = text.replace(rawToken, () => placeholder);
				continue;
			}
			const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
			if (st.size > MAX_IMAGE_BYTES) {
				errors.push(`${candidate}: image too large (${st.size} bytes, max 5MB)`);
				continue;
			}
			try {
				const res = readFileUpToBytes(abs, MAX_IMAGE_BYTES);
				if (res.tooLarge) {
					errors.push(`${candidate}: image too large (${res.bytesRead}+ bytes, max 5MB)`);
					continue;
				}
				const buf = res.buf;
				images.push(
					buildAttachedImage(
						mimeType,
						buf,
						candidate.split("/").pop() ?? candidate,
						abs,
					),
				);
				// Swap the raw token for a numbered placeholder, preserving the
				// leading whitespace the (?:^|\s) alternatives may have consumed.
				const lead = /^\s/.test(rawToken) ? " " : "";
				const placeholder = `${lead}[Image #${firstIndex + images.length - 1}]`;
				text = text.replace(rawToken, () => placeholder);
			} catch {
				errors.push(`${candidate}: unreadable`);
			}
		}
	}

	return { text: text.replace(/[ \t]{2,}/g, " ").trim(), images, videos, errors };
}

function resolvePath(cwd: string, mention: string): string {
	if (mention === "~" || mention.startsWith("~/")) {
		return resolve(homedir(), mention.slice(mention.startsWith("~/") ? 2 : 1));
	}
	return resolve(cwd, mention);
}

/**
 * Read width/height from common image headers (no external decoder).
 * PNG / GIF / JPEG / WEBP (VP8/VP8L/VP8X). Returns null if unknown.
 */
export function probeImageDimensions(
	buf: Buffer,
): { width: number; height: number } | null {
	if (buf.length < 24) return null;
	// PNG: 89 50 4E 47 … IHDR at byte 16
	if (
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47
	) {
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	}
	// GIF: GIF87a / GIF89a, size LE at 6
	if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
		return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
	}
	// JPEG: scan SOF0/1/2
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let i = 2;
		while (i < buf.length - 8) {
			if (buf[i] !== 0xff) {
				i++;
				continue;
			}
			const marker = buf[i + 1]!;
			// standalone markers without length
			if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
				i += 2;
				continue;
			}
			if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
				return {
					height: buf.readUInt16BE(i + 5),
					width: buf.readUInt16BE(i + 7),
				};
			}
			const len = buf.readUInt16BE(i + 2);
			if (len < 2) break;
			i += 2 + len;
		}
	}
	// WEBP: RIFF....WEBP
	if (
		buf.length >= 30 &&
		buf.toString("ascii", 0, 4) === "RIFF" &&
		buf.toString("ascii", 8, 12) === "WEBP"
	) {
		const fourcc = buf.toString("ascii", 12, 16);
		if (fourcc === "VP8X" && buf.length >= 30) {
			const w = 1 + buf[24]! + (buf[25]! << 8) + (buf[26]! << 16);
			const h = 1 + buf[27]! + (buf[28]! << 8) + (buf[29]! << 16);
			return { width: w, height: h };
		}
		if (fourcc === "VP8 " && buf.length >= 30) {
			// lossy: width/height 14-bit LE at offset 26
			const w = buf.readUInt16LE(26) & 0x3fff;
			const h = buf.readUInt16LE(28) & 0x3fff;
			if (w > 0 && h > 0) return { width: w, height: h };
		}
		if (fourcc === "VP8L" && buf.length >= 25) {
			// lossless: 14-bit w-1 / h-1 packed after signature byte
			const b0 = buf[21]!,
				b1 = buf[22]!,
				b2 = buf[23]!,
				b3 = buf[24]!;
			const w = 1 + (((b1 & 0x3f) << 8) | b0);
			const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
			if (w > 0 && h > 0) return { width: w, height: h };
		}
	}
	return null;
}

/** MIME → short format label (image/png → PNG). */
export function formatLabelFromMime(mediaType: string): string {
	const sub = mediaType.split("/")[1] ?? mediaType;
	if (sub === "jpeg") return "JPG";
	return sub.toUpperCase();
}

/** Human size for info panel (980.2 KB, 1.2 MB). */
export function formatByteSize(n: number): string {
	if (!(n > 0)) return "0 B";
	if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
	if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${n} B`;
}

/** Build AttachedImage with markdown-info fields from path + buffer. */
export function buildAttachedImage(
	mediaType: string,
	buf: Buffer,
	name: string,
	absPath?: string,
): AttachedImage {
	const dim = probeImageDimensions(buf);
	return {
		mediaType,
		data: buf.toString("base64"),
		name,
		path: absPath,
		sizeBytes: buf.length,
		width: dim?.width,
		height: dim?.height,
	};
}
/**
 * Scan `prompt` for @-mentions and append the referenced files' contents as a
 * "# Referenced files" section. Non-destructive: the original text (including
 * the literal "@path") is preserved so the model still sees the user's request
 * verbatim. Returns the prompt unchanged when nothing resolves.
 *
 * Image files (by extension) are encoded as base64 and returned in the
 * `images` field rather than inserted into the text block.
 */
export function expandAtMentions(prompt: string, cwd: string): AtMentionResult {
	const seen = new Set<string>();
	const blocks: string[] = [];
	const attached: string[] = [];
	const images: AttachedImage[] = [];
	const errors: string[] = [];
	let total = 0;

	for (const m of prompt.matchAll(MENTION_RE)) {
		if (attached.length + images.length >= MAX_FILES) break;
		// Trim trailing sentence punctuation that is not part of a filename.
		const raw = m[2].replace(/[.,;:!?]+$/, "");
		if (!raw) continue;
		const abs = resolvePath(cwd, raw);
		if (seen.has(abs)) continue;
		seen.add(abs);

		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(abs);
		} catch {
			continue; // missing path -> leave the @mention inline, attach nothing.
		}
		if (!st.isFile()) continue; // directories / sockets / fifos -> skip.

		// Check if this is an image file by extension.
		const ext = extname(abs).toLowerCase();
		const mimeType = IMAGE_MIME[ext];
		if (mimeType) {
			// Image file: reject oversized files before reading, and bound the fd read
			// so a file growing between statSync and openSync cannot blow memory.
			const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB cap per image
			if (st.size > MAX_IMAGE_BYTES) {
				errors.push(`${raw}: image too large (${st.size} bytes, max 5MB)`);
				continue;
			}
			try {
				const res = readFileUpToBytes(abs, MAX_IMAGE_BYTES);
				if (res.tooLarge) {
					errors.push(`${raw}: image too large (${res.bytesRead}+ bytes, max 5MB)`);
					continue;
				}
				const name = raw.split("/").pop() ?? raw;
				images.push(buildAttachedImage(mimeType, res.buf, name, abs));
			} catch {
				errors.push(`${raw}: unreadable`);
			}
			continue;
		}

		// Read at most PER_FILE_CAP+1 bytes through a file descriptor -- never trust
		// st.size, which can race: a file that grows between the stat and the read
		// would otherwise be slurped whole into memory. The +1 byte lets us tell
		// "exactly the cap" from "there is more, truncate".
		let body = "";
		let fd = -1;
		// A video @mention: describe it (format, size, duration, path) instead of
		// "(binary file, contents omitted)" so the agent knows what it has and
		// reaches for ffmpeg. The desktop attaches clips this way.
		const videoMime = VIDEO_MIME[ext];
		if (videoMime) {
			const meta = probeVideoMeta(abs);
			body = videoMarkdownInfo({ name: abs.split("/").pop() ?? abs, path: abs, mediaType: videoMime, sizeBytes: st.size, ...meta });
		} else {
			try {
				fd = openSync(abs, "r");
			} catch {
				continue; // unreadable (permissions) or vanished -> skip.
			}
		}
		if (fd >= 0) try {
			const want = PER_FILE_CAP + 1;
			const tmp = Buffer.allocUnsafe(want);
			const n = readSync(fd, tmp, 0, want, 0);
			const prefix = tmp.subarray(0, n);
			if (prefix.includes(0)) {
				body = "(binary file, contents omitted)";
			} else if (n > PER_FILE_CAP) {
				const safe = safeUtf8Slice(prefix, PER_FILE_CAP);
				body = `${safe.toString("utf8")}\n...[truncated to first ${safe.length} bytes]...`;
			} else {
				body = prefix.toString("utf8");
			}
		} catch {
			continue; // read error -> skip.
		} finally {
			try {
				closeSync(fd);
			} catch {
				/* already closed / invalid fd */
			}
		}

		// TOTAL_CAP / PER_FILE_CAP are byte budgets; body.length is a CHAR count, which
		// undercounts multi-byte UTF-8 (up to 4x for emoji / CJK-supplementary) and
		// would let the total budget leak. Measure bytes.
		const bodyBytes = Buffer.byteLength(body, "utf8");
		if (total + bodyBytes > TOTAL_CAP) break; // attachment budget exhausted.
		total += bodyBytes;
		// Use a fence longer than any backtick run in the body so file content that
		// contains ``` cannot close the quoted block early and inject prompt text.
		let maxRun = 0;
		let run = 0;
		for (let i = 0; i < body.length; i++) {
			if (body[i] === "`") {
				run++;
				if (run > maxRun) maxRun = run;
			} else {
				run = 0;
			}
		}
		const fence = "`".repeat(Math.max(3, maxRun + 1));
		blocks.push(`## @${raw}\n\n${fence}\n${body}\n${fence}`);
		attached.push(raw);
	}

	const text =
		blocks.length === 0
			? prompt
			: `${prompt}\n\n# Referenced files (from @-mentions)\n\n${blocks.join("\n\n")}`;
	return { text, attached, images, errors };
}
