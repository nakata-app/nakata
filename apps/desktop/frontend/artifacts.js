// Pure artifact logic: pull the file a tool touched out of a stream-json
// tool_call event, keep a deduped list of touched files for the session, and
// turn assistant prose into link artifacts. No DOM, no I/O — testable.
//
// Artifacts are the session's outputs: files the agent wrote/edited (with
// diff review), links it shared, and image files it produced (rendered as
// thumbnails in the gallery).

/**
 * Extract the workspace-relative file path from a tool_call event's input.
 * Mirrors the CLI's claimcheck convention: Write/Edit/MultiEdit carry
 * file_path, NotebookEdit carries notebook_path. Returns null when the event
 * is not a file-touching tool or carries no path.
 */
export function extractToolFilePath(name, input) {
	if (!input || typeof input !== "object") return null;
	if (name === "Write" || name === "Edit" || name === "MultiEdit") {
		const path = input.filePath ?? input.file_path;
		if (typeof path === "string" && path.trim()) return path.trim();
		return null;
	}
	if (name === "NotebookEdit") {
		const path = input.notebook_path;
		if (typeof path === "string" && path.trim()) return path.trim();
		return null;
	}
	return null;
}

/**
 * Add a touched file to the artifact list. Keeps insertion order, dedupes by
 * exact path, and never stores an empty string. Returns a new array (or the
 * same reference when nothing changed).
 */
export function addArtifact(artifacts, path) {
	if (!path || artifacts.includes(path)) return artifacts;
	return [...artifacts, path];
}

/** Extract image files reported by the image tool in its `saved:` result line. */
export function extractSavedImagePaths(content) {
	if (typeof content !== "string") return [];
	const paths = [];
	const re = /(?:^|\n)\s*saved:\s*([^\n]+?\.(?:png|jpe?g|webp|gif|avif|bmp|svg))\s*$/gim;
	for (const match of content.matchAll(re)) {
		const path = match[1]?.trim();
		if (path && !paths.includes(path)) paths.push(path);
	}
	return paths;
}

/** Best-effort display name for an artifact path (its basename). */
export function artifactName(path) {
	const parts = path.split("/");
	return parts[parts.length - 1] || path;
}

const IMAGE_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"svg",
	"bmp",
	"avif",
]);

/** True when the path ends in a raster/vector image extension. */
export function isImagePath(path) {
	const dot = path.lastIndexOf(".");
	if (dot < 0 || dot === path.length - 1) return false;
	return IMAGE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

const IMAGE_MIME = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	bmp: "image/bmp",
	avif: "image/avif",
};

/** Best-effort MIME type for an image path (for data: thumbnail URLs). */
export function imageMime(path) {
	const dot = path.lastIndexOf(".");
	if (dot < 0) return "image/png";
	return IMAGE_MIME[path.slice(dot + 1).toLowerCase()] ?? "image/png";
}

/**
 * Append new links (from extractLinks) to the artifact link list, deduped by
 * url and preserving insertion order. Returns a new array when anything was
 * added, or the same reference otherwise.
 */
export function addLinks(links, incoming) {
	let next = links;
	for (const link of incoming ?? []) {
		if (!link || !link.url) continue;
		if (next.some((existing) => existing.url === link.url)) continue;
		next = [...next, link];
	}
	return next;
}

/** Trim trailing punctuation a sentence would add right after a URL. */
function trimTrailing(url) {
	return url.replace(/[).,;:!?'"\u201d\u2019]+$/, "");
}

/**
 * Extract shareable links from assistant prose. Handles markdown links
 * `[label](url)` (with optional ` "title"`), reference-style bare URLs, and
 * bare http(s) URLs. Returns [{ url, label }] deduped by url; label falls
 * back to the url. Bare URLs are trimmed of trailing sentence punctuation.
 */
export function extractLinks(text) {
	if (!text) return [];
	const out = [];
	const seen = new Set();
	const push = (url, label) => {
		const clean = trimTrailing(url.trim());
		if (!clean || seen.has(clean)) return;
		seen.add(clean);
		out.push({ url: clean, label: (label && label.trim()) || clean });
	};

	// [label](url) and [label](url "title")
	const mdRe = /\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
	for (const m of text.matchAll(mdRe)) push(m[2], m[1]);

	// Bare https?:// URLs not already consumed inside a markdown link.
	const bareRe = /https?:\/\/[^\s<>"'`]+/g;
	for (const m of text.matchAll(bareRe)) {
		// A bare match whose first char sits right after "(" is the target of
		// a markdown link already captured above — skip it to avoid dupes.
		const start = m.index ?? 0;
		if (start > 0 && text[start - 1] === "(") continue;
		push(m[0]);
	}
	return out;
}

/**
 * Filter artifacts by a case-insensitive query over names, paths and urls.
 * An empty query returns the inputs unchanged. Returns { files, links }.
 */
export function filterArtifacts(files, links, query) {
	const q = (query ?? "").trim().toLowerCase();
	if (!q) return { files, links };
	return {
		files: files.filter(
			(path) =>
				path.toLowerCase().includes(q) ||
				artifactName(path).toLowerCase().includes(q),
		),
		links: links.filter(
			(link) =>
				link.url.toLowerCase().includes(q) ||
				link.label.toLowerCase().includes(q),
		),
	};
}
