// Pure attachment logic: format byte counts, cap file sizes, and compose a
// prompt that carries attached files as explicit context for the engine.
// Kept DOM-free so it is unit-testable in Node like the other frontend
// modules (FileReader lives in app.js).

export const MAX_ATTACH_BYTES = 256 * 1024; // per-file cap
export const MAX_ATTACHMENTS = 10; // Nano Banana 2.1 accepts ten image references
export const MAX_CONTENT_CHARS = 24_000; // per-file content shown in the prompt
/** Images go to the model as pixels; the engine caps each one at 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Other binary files (PDF, archives…) travel as a path the agent can open. */
export const MAX_BINARY_BYTES = 25 * 1024 * 1024;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
/** Video and audio: saved in chunks and handed to the agent as a path, which
 *  it opens with ffmpeg (frames, audio) or transcribes. */
export const MAX_MEDIA_BYTES = 500 * 1024 * 1024;
const VIDEO_EXTS = new Set(["mp4", "mov", "m4v", "webm", "mkv", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "m4a", "wav", "aac", "ogg", "flac"]);

/** "video" / "audio" for media files, else null. */
export function mediaKind(name) {
	const ext = extOf(name);
	return VIDEO_EXTS.has(ext) ? "video" : AUDIO_EXTS.has(ext) ? "audio" : null;
}

function extOf(name) {
	const m = /\.([A-Za-z0-9]+)$/.exec(String(name ?? ""));
	return m ? m[1].toLowerCase() : "";
}

/** True for the image formats the engine sends to the model as pixels. */
export function isImageName(name) {
	return IMAGE_EXTS.has(extOf(name));
}

/** A NUL byte in the first 8 KB marks a file as binary (same rule as git). */
export function looksBinary(bytes) {
	const n = Math.min(bytes?.length ?? 0, 8192);
	for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
	return false;
}

/** How a picked file is attached: inline text, an image, or a path reference. */
export function attachmentKind(name, bytes) {
	if (isImageName(name)) return "image";
	const media = mediaKind(name);
	if (media) return media;
	return looksBinary(bytes) ? "file" : "text";
}

/** Size cap for an attachment kind. */
export function maxBytesFor(kind) {
	if (kind === "video" || kind === "audio") return MAX_MEDIA_BYTES;
	return kind === "image" ? MAX_IMAGE_BYTES : kind === "file" ? MAX_BINARY_BYTES : MAX_ATTACH_BYTES;
}

/** Human-readable byte count: "430 B", "12 KB", "1.4 MB". */
export function formatSize(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Cap text to maxChars, keeping whole characters and adding an ellipsis. */
export function truncateText(text, maxChars = MAX_CONTENT_CHARS) {
	if (typeof text !== "string") return "";
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n… (truncated)`;
}

/**
 * Compose the final prompt from the raw instruction and attached files.
 * files: [{ name, path, content, bytes }]. Files over MAX_ATTACH_BYTES are
 * skipped (the caller surfaces the skip in the UI); an empty prompt with no
 * files stays unchanged.
 */
export function buildPrompt(prompt, files = []) {
	// Saved images and binaries are referenced as @path: the engine attaches
	// images to the message as pixels and gives the agent the path for others.
	const refs = files.filter((f) => f && typeof f.savedPath === "string" && f.savedPath);
	const usable = files.filter(
		(f) => f && !f.savedPath && f.content != null && f.bytes <= MAX_ATTACH_BYTES,
	);
	if (!usable.length && !refs.length) return prompt;
	const refBlocks = refs.map((f) => {
		const kind = f.kind === "image" || f.kind === "video" || f.kind === "audio" ? f.kind : "file";
		const role = kind === "image" && ["MODEL", "PRODUCT", "BACKGROUND", "POSE", "STYLE", "REFERENCE"].includes(f.referenceRole)
			? " [" + f.referenceRole + "]"
			: "";
		return "Attached " + kind + role + ": " + f.name + " @" + f.savedPath;
	});
	// The model cannot watch or hear a file: say how to get at it.
	if (refs.some((f) => f.kind === "video" || f.kind === "audio")) {
		refBlocks.push("(Video/audio attachments are files on disk: use ffmpeg to pull out frames or the audio track, and transcribe speech, rather than reading the bytes.)");
	}
	const blocks = refBlocks.concat(usable.map((f) => {
		const label = f.path || f.name;
		const size = formatSize(f.bytes);
		return `Attached file: ${label} (${size})\n\`\`\`\n${truncateText(
			f.content,
		)}\n\`\`\``;
	}));
	const trimmed = prompt.trim();
	const imageRefs = refs.filter((f) => f.kind === "image" && typeof f.savedPath === "string" && f.savedPath);
	if (/^\/image(?:\s|$)/i.test(trimmed) && imageRefs.length > 0) {
		const flags = imageRefs.map((f) => "--img " + f.savedPath).join(" ");
		const roleMap = imageRefs.map((f, i) => "Image " + (i + 1) + " = " + (f.referenceRole || "REFERENCE") + " (" + f.name + ")").join("; ");
		const otherBlocks = refBlocks.filter((_, i) => refs[i]?.kind !== "image");
		const extras = usable.map((f) => "Attached file: " + (f.path || f.name) + " (" + formatSize(f.bytes) + ")\n" + truncateText(f.content));
		return [trimmed, flags, "Reference image roles: " + roleMap, ...otherBlocks, ...extras].filter(Boolean).join("\n\n");
	}
	return trimmed ? trimmed + "\n\n---\n\n" + blocks.join("\n\n") : blocks.join("\n\n");
}

const REF_LINE = /^Attached (image|file|video|audio)(?: \[(MODEL|PRODUCT|BACKGROUND|POSE|STYLE|REFERENCE)\])?: (.+) @(~\/\.nakata\/attachments\/[A-Za-z0-9.\-]+)$/;
const MEDIA_HINT = /^\(Video\/audio attachments are files on disk:/;

/**
 * Split the attachment reference lines buildPrompt added back out of a sent
 * prompt, so the conversation can show a thumbnail or a file chip instead of
 * the raw @path. Returns the remaining text and the references in order.
 */
export function splitAttachmentRefs(text) {
	const refs = [];
	const kept = [];
	const commandImagePaths = [];
	let commandImageRoles = [];
	for (const line of String(text ?? "").split("\n")) {
		const m = REF_LINE.exec(line);
		if (m) refs.push({ kind: m[1], ...(m[2] ? { role: m[2] } : {}), name: m[3], path: m[4] });
		else if (line.startsWith("--img ")) {
			for (const match of line.matchAll(/--img\s+(~\/\.nakata\/attachments\/[^\s]+)/g)) commandImagePaths.push(match[1]);
		} else if (line.startsWith("Reference image roles: ")) {
			commandImageRoles = [...line.matchAll(/Image\s+\d+\s*=\s*(MODEL|PRODUCT|BACKGROUND|POSE|STYLE|REFERENCE)\s+\(([^)]+)\)/g)]
				.map((match) => ({ role: match[1], name: match[2] }));
		} else if (!MEDIA_HINT.test(line)) kept.push(line);
	}
	for (let i = 0; i < commandImagePaths.length; i++) {
		const info = commandImageRoles[i];
		const imagePath = commandImagePaths[i];
		refs.push({
			kind: "image",
			...(info ? { role: info.role } : {}),
			name: info?.name || imagePath.split("/").pop() || "image",
			path: imagePath,
		});
	}
	if (refs.length === 0) return { text: String(text ?? ""), refs };
	// Drop the separator buildPrompt puts before attachment blocks.
	let body = kept.join("\n").replace(/\n+$/, "");
	if (body.endsWith("\n---")) body = body.slice(0, -4).replace(/\n+$/, "");
	else if (body === "---") body = "";
	return { text: body, refs };
}
