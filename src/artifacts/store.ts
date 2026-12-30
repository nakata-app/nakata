// Artifact store: long model outputs (code fences, huge prose) land here as
// named files so the TUI chat stays short. "canvas" idea, TUI form:
// disk file + chat card, not a split pane (terminal has one column).

import {
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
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
const ARTIFACT_ID_RE = /^[0-9a-f]{8}$/;
const ARTIFACT_JSON_RE = /^[0-9a-f]{8}\.json$/;
const INDEX_FILE_NAME = ".artifacts-index.v1";

function appendIndexEntry(dir: string, id: string, createdAt: string): void {
	const indexPath = join(dir, INDEX_FILE_NAME);
	const st = lstatSync(indexPath, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) return;
	try {
		const flags =
			constants.O_WRONLY |
			constants.O_APPEND |
			constants.O_CREAT |
			(constants.O_NOFOLLOW ?? 0);
		const fd = openSync(indexPath, flags, 0o600);
		try {
			const buf = Buffer.from(`${id}\t${createdAt}\n`, "utf8");
			let off = 0;
			while (off < buf.length) {
				const n = writeSync(fd, buf, off, buf.length - off);
				if (n <= 0) break;
				off += n;
			}
		} finally {
			closeSync(fd);
		}
	} catch {
		/* best-effort index */
	}
}

function writeIndexFile(dir: string, entries: Map<string, string>): void {
	const indexPath = join(dir, INDEX_FILE_NAME);
	const st = lstatSync(indexPath, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) return;
	const tmp = `${indexPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		let content = "";
		for (const [id, createdAt] of entries) {
			content += `${id}\t${createdAt}\n`;
		}
		writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, indexPath);
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
	}
}

function readIndexFile(dir: string): Map<string, string> | null {
	const indexPath = join(dir, INDEX_FILE_NAME);
	const st = lstatSync(indexPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return null;
	try {
		const raw = readFileSync(indexPath, "utf8");
		const map = new Map<string, string>();
		for (const line of raw.split("\n")) {
			if (!line) continue;
			const tab = line.indexOf("\t");
			if (tab !== 8) continue;
			const id = line.slice(0, 8);
			const createdAt = line.slice(9);
			if (ARTIFACT_ID_RE.test(id) && createdAt.length > 0) {
				map.set(id, createdAt);
			}
		}
		return map;
	} catch {
		return null;
	}
}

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
	appendIndexEntry(dir, id, meta.createdAt);
	return meta;
}

function loadArtifactMetaWithDir(id: string, dir: string, dirReal: string): ArtifactMeta | null {
	if (!ARTIFACT_ID_RE.test(id)) return null;
	const metaPath = join(dir, `${id}.json`);
	const metaStat = lstatSync(metaPath, { throwIfNoEntry: false });
	if (!metaStat) {
		// Fallback: find file starting with id-
		try {
			const hit = readdirSync(dir).find(
				(f) => f.startsWith(`${id}-`) && !f.endsWith(".json"),
			);
			if (!hit) return null;
			const path = join(dir, hit);
			if (!realpathSync(path).startsWith(dirReal + "/")) return null;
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
	if (metaStat.isSymbolicLink() || !metaStat.isFile()) return null;
	try {
		if (realpathSync(metaPath) !== join(dirReal, `${id}.json`)) return null;
		const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ArtifactMeta;
		if (meta?.id !== id || typeof meta.path !== "string") return null;
		// Metadata is editable JSON. Never let it redirect open/render/read to
		// an arbitrary file (including a symlink outside the artifacts directory).
		if (!basename(meta.path).startsWith(`${id}-`)) return null;
		if (resolve(dirname(meta.path)) !== resolve(dir)) return null;
		if (existsSync(meta.path) && !realpathSync(meta.path).startsWith(dirReal + "/")) return null;
		return meta;
	} catch {
		return null;
	}
}

export function loadArtifactMeta(id: string): ArtifactMeta | null {
	// Artifact IDs are generated as eight lowercase hex characters. Never allow
	// user-supplied slash-command IDs to become filesystem path segments.
	if (!ARTIFACT_ID_RE.test(id)) return null;
	const dir = ensureDir();
	let dirReal: string;
	try {
		dirReal = realpathSync(dir);
	} catch {
		return null;
	}
	return loadArtifactMetaWithDir(id, dir, dirReal);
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
	const maxItems = Math.max(1, limit);
	const dir = ensureDir();
	let dirReal: string;
	let entries;
	try {
		dirReal = realpathSync(dir);
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const presentIds = new Set<string>();
	for (const entry of entries) {
		if (entry.isFile() && ARTIFACT_JSON_RE.test(entry.name)) {
			presentIds.add(entry.name.slice(0, 8));
		}
	}
	if (presentIds.size === 0) return [];

	const indexed = readIndexFile(dir) ?? new Map<string, string>();
	let indexDirty = indexed.size === 0;

	// Prune deleted/symlinked IDs from the index view.
	for (const id of indexed.keys()) {
		if (!presentIds.has(id)) {
			indexed.delete(id);
			indexDirty = true;
		}
	}

	// Read only IDs missing from the index (0 reads on warm path).
	for (const id of presentIds) {
		if (indexed.has(id)) continue;
		indexDirty = true;
		try {
			const meta = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Partial<ArtifactMeta>;
			if (meta?.id === id && typeof meta.createdAt === "string" && typeof meta.path === "string") {
				indexed.set(id, meta.createdAt);
			}
		} catch {
			/* skip corrupt json */
		}
	}

	if (indexDirty) {
		writeIndexFile(dir, indexed);
	}

	const candidates: Array<{ id: string; createdAt: string }> = [];
	for (const [id, createdAt] of indexed) {
		candidates.push({ id, createdAt });
	}
	candidates.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

	// Verify only the top candidates needed to fill `maxItems` valid entries.
	const out: ArtifactMeta[] = [];
	let refreshedIndex = false;
	for (const cand of candidates) {
		const verified = loadArtifactMetaWithDir(cand.id, dir, dirReal);
		if (!verified) continue;
		if (verified.createdAt !== cand.createdAt) {
			indexed.set(cand.id, verified.createdAt);
			refreshedIndex = true;
		}
		out.push(verified);
		if (out.length >= maxItems) break;
	}
	if (refreshedIndex) {
		out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
		writeIndexFile(dir, indexed);
	}
	return out;
}