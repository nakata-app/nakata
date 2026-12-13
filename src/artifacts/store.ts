// Artifact store: long model outputs (code fences, huge prose) land here as
// named files so the TUI chat stays short. "canvas" idea, TUI form:
// disk file + chat card, not a split pane (terminal has one column).

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export interface ArtifactMeta {
	id: string;
	/** Display title (filename or first heading). */
	title: string;
	/** Language tag from the fence, or "text" / "md". */
	language: string;
	/** Absolute path on disk. */
	path: string;
	/** Byte length of body. */
	bytes: number;
	/** Line count of body. */
	lines: number;
	/** ISO created time. */
	createdAt: string;
	/** Session that produced it (optional). */
	sessionId?: string;
	/** Project cwd when created (optional). */
	cwd?: string;
}

const ARTIFACTS_DIR = join(homedir(), ".svelka", "artifacts");

export function artifactsDir(): string {
	return ARTIFACTS_DIR;
}

function ensureDir(): string {
	if (!existsSync(ARTIFACTS_DIR)) {
		mkdirSync(ARTIFACTS_DIR, { recursive: true });
	}
	return ARTIFACTS_DIR;
}

/** Safe file stem: alnum, dash, underscore, dot. */
function safeStem(raw: string): string {
	const s = raw
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 48);
	return s || "artifact";
}

function extForLanguage(language: string): string {
	const lang = language.toLowerCase().trim();
	const map: Record<string, string> = {
		ts: "ts",
		tsx: "tsx",
		js: "js",
		jsx: "jsx",
		typescript: "ts",
		javascript: "js",
		py: "py",
		python: "py",
		rs: "rs",
		rust: "rs",
		go: "go",
		json: "json",
		md: "md",
		markdown: "md",
		html: "html",
		css: "css",
		scss: "scss",
		sql: "sql",
		sh: "sh",
		bash: "sh",
		zsh: "sh",
		yaml: "yml",
		yml: "yml",
		toml: "toml",
		swift: "swift",
		kt: "kt",
		java: "java",
		c: "c",
		cpp: "cpp",
		h: "h",
		text: "txt",
		txt: "txt",
	};
	return map[lang] ?? (lang && /^[a-z0-9]+$/i.test(lang) ? lang.slice(0, 8) : "txt");
}

function shortId(): string {
	return randomBytes(4).toString("hex");
}

/**
 * Persist body to ~/.svelka/artifacts/<id>-<title>.<ext> and return meta.
 */
export function saveArtifact(opts: {
	body: string;
	language?: string;
	title?: string;
	sessionId?: string;
	cwd?: string;
}): ArtifactMeta {
	const dir = ensureDir();
	const language = (opts.language || "text").trim() || "text";
	const title = safeStem(opts.title || language || "artifact");
	const id = shortId();
	const ext = extForLanguage(language);
	const filename = `${id}-${title}.${ext}`;
	const path = join(dir, filename);
	const body = opts.body.endsWith("\n") ? opts.body : `${opts.body}\n`;
	writeFileSync(path, body, "utf8");
	const lines = body.length === 0 ? 0 : body.split("\n").length - (body.endsWith("\n") ? 1 : 0);
	const meta: ArtifactMeta = {
		id,
		title,
		language,
		path,
		bytes: Buffer.byteLength(body, "utf8"),
		lines: Math.max(1, lines),
		createdAt: new Date().toISOString(),
		sessionId: opts.sessionId,
		cwd: opts.cwd,
	};
	// Side-car meta for list/show without re-parsing filenames alone.
	writeFileSync(
		join(dir, `${id}.json`),
		JSON.stringify(meta, null, 2) + "\n",
		"utf8",
	);
	return meta;
}

export function loadArtifactMeta(id: string): ArtifactMeta | null {
	// Artifact IDs are generated as eight lowercase hex characters. Never allow
	// user-supplied slash-command IDs to become filesystem path segments.
	if (!/^[0-9a-f]{8}$/.test(id)) return null;
	const dir = ensureDir();
	const metaPath = join(dir, `${id}.json`);
	if (existsSync(metaPath) && realpathSync(metaPath) !== join(realpathSync(dir), `${id}.json`)) return null;
	if (!existsSync(metaPath)) {
		// Fallback: find file starting with id-
		try {
			const hit = readdirSync(dir).find(
				(f) => f.startsWith(`${id}-`) && !f.endsWith(".json"),
			);
			if (!hit) return null;
			const path = join(dir, hit);
			if (!realpathSync(path).startsWith(realpathSync(dir) + "/")) return null;
			const st = statSync(path);
			const body = readFileSync(path, "utf8");
			return {
				id,
				title: hit.replace(new RegExp(`^${id}-`), "").replace(/\.[^.]+$/, ""),
				language: "text",
				path,
				bytes: st.size,
				lines: body.split("\n").length,
				createdAt: st.mtime.toISOString(),
			};
		} catch {
			return null;
		}
	}
	try {
		const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ArtifactMeta;
		if (meta?.id !== id || typeof meta.path !== "string") return null;
		// Metadata is editable JSON. Never let it redirect open/render/read to
		// an arbitrary file (including a symlink outside the artifacts directory).
		if (!basename(meta.path).startsWith(`${id}-`)) return null;
		if (resolve(dirname(meta.path)) !== resolve(dir)) return null;
		if (existsSync(meta.path) && !realpathSync(meta.path).startsWith(realpathSync(dir) + "/")) return null;
		return meta;
	} catch {
		return null;
	}
}

export function readArtifactBody(id: string): string | null {
	const meta = loadArtifactMeta(id);
	if (!meta || !existsSync(meta.path)) return null;
	try {
		return readFileSync(meta.path, "utf8");
	} catch {
		return null;
	}
}

/** Newest first. */
export function listArtifacts(limit = 20): ArtifactMeta[] {
	const dir = ensureDir();
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const out: ArtifactMeta[] = [];
	for (const f of files) {
		try {
			const meta = JSON.parse(
				readFileSync(join(dir, f), "utf8"),
			) as ArtifactMeta;
			if (meta?.id && meta?.path) {
				const verified = loadArtifactMeta(meta.id);
				if (verified) out.push(verified);
			}
		} catch {
			/* skip */
		}
	}
	out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
	return out.slice(0, Math.max(1, limit));
}