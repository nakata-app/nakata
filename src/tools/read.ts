// Svelka read tool, reads text files with offset/limit, line numbers (cat -n style).
// Records reads into ctx.readFileState for read-before-edit enforcement.
// Rejects directories, missing files, and binary files.
//
// Ported faithfully from svelka/src/tools/read.ts (which is itself a clean
// provider-neutral port of the reference FileReadTool), then adapted to the
// Svelka Tool contract (types.ts). Removed:
//   - SDK/TUI coupling
//   - native-dep image/PDF decoding. Image + PDF reads ARE supported,
//     but via the vision fallback (Gemini reads both natively over the existing
//     /chat/completions path, no native deps); see the DESCRIBE_MIME branch.
//     Notebook (.ipynb) read is plain JSON, also no native deps.
//   - zod (inputSchema is a plain JSON Schema literal)
//   - buildTool/factory (Tool object is assembled inline)
//   - FileReadState extras (offset/limit/fromRead/encoding/isPartialView)
//     because Svelka's readFileState only stores {content, timestamp}
//
// No new npm dependencies. Uses: node:fs, node:path, node:os (all built-ins).

import { createReadStream, readdirSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	normalize,
	relative,
	resolve,
	sep,
} from "node:path";
import {
	describeImagesViaFallback,
	loadVisionConfig,
} from "../provider/vision.ts";
import { detectBufferEncoding, stateKey } from "./file-state.ts";
import { renderNotebook } from "./notebook-render.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { resolveUri, URI_SCHEMES } from "./uri-resolvers.ts";

// ── Caps ────────────────────────────────────────────────────────────────────

/** 256 KB, gates total file size (no bypass when limit is omitted). */
const MAX_FILE_SIZE_BYTES = 256 * 1024;
/** 5 MB, raw size cap for .ipynb (JSON, read whole; output still token-capped). */
const NOTEBOOK_MAX_BYTES = 5 * 1024 * 1024;
/** ~25 000, gates output token count after slicing. */
const DEFAULT_MAX_OUTPUT_TOKENS = 25_000;
/** Files over 10 MB are read line-by-line via a streaming path. */
const FAST_PATH_MAX_SIZE = 10 * 1024 * 1024;
/** Minimum output length (chars) required to trigger duplicate-read suppression. */
const MIN_DEDUP_CHARS = 2_000;
/** Provider-neutral token estimate: ~4 chars/token (no API roundtrip). */
const CHARS_PER_TOKEN = 4;

function maxOutputTokens(): number {
	const raw = process.env.SVELKA_FILE_READ_MAX_OUTPUT_TOKENS;
	if (raw) {
		const n = Number.parseInt(raw, 10);
		if (!Number.isNaN(n) && n > 0) return n;
	}
	return DEFAULT_MAX_OUTPUT_TOKENS;
}

function estimateTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function formatKB(bytes: number): string {
	return `${(bytes / 1024).toFixed(0)} KB`;
}

// ── Path helpers ─────────────────────────────────────────────────────────────
// Inlined from shared/file-state.ts + shared/path-suggest.ts.

function expandPath(filePath: string, cwd: string): string {
	let p = filePath.trim();
	if (p === "~") {
		p = homedir();
	} else if (p.startsWith("~/")) {
		p = join(homedir(), p.slice(2));
	}
	return isAbsolute(p) ? normalize(p) : resolve(cwd, p);
}

function didYouMeanSuffix(requestedPath: string, cwd: string): string {
	// Suggestion 1: dropped-repo-folder pattern.
	// The model wrote /parent/x/y but the real file is /parent/<repo>/x/y.
	try {
		let resolvedCwd = cwd;
		try {
			resolvedCwd = realpathSync(cwd);
		} catch {
			// use as-is
		}
		const cwdParent = dirname(resolvedCwd);
		const cwdParentPrefix = cwdParent === sep ? sep : cwdParent + sep;
		if (
			requestedPath.startsWith(cwdParentPrefix) &&
			!requestedPath.startsWith(resolvedCwd + sep) &&
			requestedPath !== resolvedCwd
		) {
			const corrected = join(resolvedCwd, relative(cwdParent, requestedPath));
			try {
				statSync(corrected);
				return ` Did you mean ${corrected}?`;
			} catch {
				// no hit
			}
		}
	} catch {
		// swallow
	}

	// Suggestion 2: same directory, different extension.
	try {
		const dir = dirname(requestedPath);
		const base = basename(requestedPath, extname(requestedPath));
		const files = readdirSync(dir);
		const match = files.find(
			(f) => basename(f, extname(f)) === base && join(dir, f) !== requestedPath,
		);
		if (match) return ` Did you mean ${match}?`;
	} catch {
		// swallow
	}

	return "";
}

// ── Large-file streaming path ─────────────────────────────────────────────────
// For files over FAST_PATH_MAX_SIZE: scan 512 KB chunks, accumulate only the
// requested line range. Prevents memory ballooning when slicing a huge file.
// Ported from read.ts streamLineRange (faithful).

function streamLineRange(
	filePath: string,
	lineOffset: number,
	limit: number,
): Promise<{ selected: string[]; totalLines: number }> {
	return new Promise((resolveP, reject) => {
		const endLine =
			limit === Number.POSITIVE_INFINITY
				? Number.POSITIVE_INFINITY
				: lineOffset + limit;
		const selected: string[] = [];
		let lineIndex = 0;
		let partial = "";
		let firstChunk = true;
		const stream = createReadStream(filePath, {
			encoding: "utf8",
			highWaterMark: 512 * 1024,
		});
		stream.on("data", (chunk) => {
			let data = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (firstChunk) {
				firstChunk = false;
				// Strip BOM
				if (data.charCodeAt(0) === 0xfeff) data = data.slice(1);
			}
			data = partial.length > 0 ? partial + data : data;
			partial = "";
			let startPos = 0;
			let newlinePos = data.indexOf("\n", startPos);
			while (newlinePos !== -1) {
				if (lineIndex >= lineOffset && lineIndex < endLine) {
					let line = data.slice(startPos, newlinePos);
					if (line.endsWith("\r")) line = line.slice(0, -1);
					selected.push(line);
				}
				lineIndex++;
				startPos = newlinePos + 1;
				newlinePos = data.indexOf("\n", startPos);
			}
			// Carry the trailing fragment only while inside the selected range.
			// Outside it we just count newlines (no unbounded growth).
			if (
				startPos < data.length &&
				lineIndex >= lineOffset &&
				lineIndex < endLine
			) {
				partial = data.slice(startPos);
			}
		});
		stream.once("end", () => {
			let line = partial;
			if (line.endsWith("\r")) line = line.slice(0, -1);
			// A file's final newline terminates the last line; the empty fragment
			// after it is NOT a real line (matches cat -n + the whole-file path).
			// Only an unterminated final line (non-empty partial) counts.
			if (line !== "") {
				if (lineIndex >= lineOffset && lineIndex < endLine) selected.push(line);
				lineIndex++;
			}
			resolveP({ selected, totalLines: lineIndex });
		});
		stream.once("error", reject);
	});
}

async function readTextStreaming(
	filePath: string,
	mtimeMs: number,
	ctx: ToolContext,
	lineOffset: number,
	limitLines: number,
	offsetInput: number | undefined,
): Promise<ToolResultData> {
	let selected: string[];
	let totalLines: number;
	try {
		({ selected, totalLines } = await streamLineRange(
			filePath,
			lineOffset,
			limitLines,
		));
	} catch (err: unknown) {
		return {
			content: `Error reading file: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	if (selected.length === 0 || lineOffset >= totalLines) {
		ctx.readFileState.set(stateKey(filePath), {
			content: "",
			timestamp: Math.floor(mtimeMs),
		});
		return {
			content: `<system-reminder>Warning: the file exists but is shorter than the provided offset (${offsetInput ?? 1}). The file has ${totalLines} lines.</system-reminder>`,
		};
	}

	const sliceContent = selected.join("\n");

	// Binary guard, mirrors the fast path: a NUL byte means this is not text. The
	// fast path checks the whole buffer; here we check the streamed slice (a binary
	// file's slice reliably contains NULs), so a >10 MB binary read with a limit is
	// rejected instead of leaking raw bytes into the model context.
	if (sliceContent.includes(String.fromCharCode(0))) {
		return {
			content: `Error: Cannot read binary file as text: ${filePath}`,
			isError: true,
		};
	}

	const tokens = estimateTokens(sliceContent);
	const cap = maxOutputTokens();
	if (tokens > cap) {
		return {
			content:
				`File content (${tokens} tokens) exceeds maximum allowed tokens (${cap}). ` +
				"Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.",
			// Recoverable via offset/limit: this is guidance, not a failure. A tool
			// error ([tool error] on the wire) tends to make the model abandon Read
			// instead of retrying a smaller slice.
			isError: false,
		};
	}

	const result = selected
		.map((line, i) => `${lineOffset + i + 1}\t${line}`)
		.join("\n");

	ctx.readFileState.set(stateKey(filePath), {
		content: sliceContent,
		timestamp: Math.floor(mtimeMs),
	});

	if (!ctx.readRangeState) ctx.readRangeState = new Set<string>();
	const rangeKey = `${stateKey(filePath)}:${Math.floor(mtimeMs)}:${lineOffset}:${limitLines}`;
	if (result.length >= MIN_DEDUP_CHARS && ctx.readRangeState.has(rangeKey) && !process.env.SVELKA_NO_READ_DEDUP) {
		const startLine = lineOffset + 1;
		const endLine = limitLines === Number.POSITIVE_INFINITY ? totalLines : Math.min(totalLines, lineOffset + limitLines);
		return {
			content: `[File content unchanged since previous read: ${basename(filePath)} (lines ${startLine}-${endLine}, ${totalLines} lines total). Full content is already present in conversation history above.]`,
		};
	}
	ctx.readRangeState.add(rangeKey);
	return { content: result };
}

// ── Jupyter notebook (.ipynb) rendering ───────────────────────────────────────
// Notebook (.ipynb) rendering lives in ./notebook-render.ts (imported above); the
// Read tool just parses bytes and delegates to renderNotebook().

// ── Core execute ──────────────────────────────────────────────────────────────

async function executeRead(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	// Validate and extract input.
	const rawPath = typeof input.file_path === "string" ? input.file_path : "";
	if (!rawPath) {
		return {
			content: "file_path is required and must be a non-empty string.",
			isError: true,
		};
	}

	// Internal URI schemes (agent://, mcp://) resolve through a registry instead
	// of the filesystem. A non-URI path, or an unregistered scheme, returns null
	// here and falls through to the normal file read below.
	const uriResult = await resolveUri(rawPath, ctx);
	if (uriResult) return uriResult;

	const offsetInput =
		typeof input.offset === "number" &&
		Number.isInteger(input.offset) &&
		input.offset >= 0
			? input.offset
			: undefined;
	const limitInput =
		typeof input.limit === "number" &&
		Number.isInteger(input.limit) &&
		input.limit > 0
			? input.limit
			: undefined;

	const filePath = expandPath(rawPath, ctx.cwd);

	// Stat, reject missing / not-a-file.
	let stats: import("node:fs").Stats;
	try {
		stats = await stat(filePath);
	} catch {
		return {
			content:
				`File does not exist. Note: your current working directory is ${ctx.cwd}.` +
				didYouMeanSuffix(filePath, ctx.cwd),
			isError: true,
		};
	}

	if (!stats.isFile()) {
		const kind = stats.isDirectory() ? "directory" : "non-file";
		return {
			content: `Error: Not a file (${kind}): ${filePath}`,
			isError: true,
		};
	}

	// NOTE: no "file unchanged" dedup stub. readFileState is keyed by path only
	// (no per-range key), so a path+mtime dedup wrongly returns the stub for a
	// DIFFERENT range (chunked reads) or after a prior ranged read. Returning the
	// actual content on every read is always correct; the modest token cost of an
	// identical re-read is acceptable. (A range-aware cache can restore this later.)

	// Images and PDFs can't be read as text. Describe/summarize them via the vision
	// fallback (a side call to a vision-capable model; Gemini reads both natively)
	// so the model gets usable content instead of a dead end. Degrades gracefully
	// to a clear, model-readable note when no vision key is configured (no network
	// call in that case).
	const ext = extname(filePath).slice(1).toLowerCase();
	const DESCRIBE_MIME: Record<string, string> = {
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		pdf: "application/pdf",
	};
	const describeMime = DESCRIBE_MIME[ext];
	if (describeMime) {
		const isPdf = ext === "pdf";
		const kind = isPdf ? "PDF" : "image";
		// PDFs run larger than images; give them more headroom before the cap.
		const maxBytes = (isPdf ? 15 : 5) * 1024 * 1024;
		if (stats.size > maxBytes) {
			return {
				content: `Error: ${kind} .${ext} is ${formatKB(stats.size)}; too large to read (max ${maxBytes / 1024 / 1024}MB). Inspect it with a shell command.`,
				isError: true,
			};
		}
		let buf: Buffer;
		try {
			buf = await readFile(filePath);
		} catch (err: unknown) {
			return {
				content: `Error reading ${kind}: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
		const vision = await describeImagesViaFallback(
			[{ mediaType: describeMime, dataBase64: buf.toString("base64") }],
			loadVisionConfig(),
			{
				prompt: isPdf
					? `Read this PDF (${basename(filePath)}) and summarize its contents thoroughly: structure, sections, key text, tables, and notable details.`
					: `Describe this image (${basename(filePath)}) thoroughly: subject, layout, any visible text, colors, and notable details.`,
				maxTokens: isPdf ? 2048 : undefined,
			},
		);
		return vision.ok
			? {
					content: `[${kind} ${basename(filePath)} (${ext}, ${formatKB(stats.size)}) read by a vision model]\n${vision.text}`,
					isError: false,
				}
			: {
					content: `${kind} .${ext} could not be read: ${vision.text}\nInspect it with a shell command (e.g. \`file ${basename(filePath)}\`).`,
					isError: true,
				};
	}
	if (ext === "ipynb") {
		// Notebook read (plan §1.5): parse the .ipynb JSON and render every cell with
		// its source + outputs as text. offset/limit do not apply (cells, not lines).
		if (stats.size > NOTEBOOK_MAX_BYTES) {
			return {
				content:
					`Notebook (${formatKB(stats.size)}) exceeds the maximum readable size (${formatKB(NOTEBOOK_MAX_BYTES)}). ` +
					"Inspect it with a shell command instead.",
				isError: true,
			};
		}
		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (err: unknown) {
			return {
				content: `Error reading notebook: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
		const rendered = renderNotebook(raw);
		if (!rendered.ok) {
			return {
				content: `Error: ${filePath} is not a valid Jupyter notebook (${rendered.error}).`,
				isError: true,
			};
		}
		const nbTokens = estimateTokens(rendered.content);
		const nbCap = maxOutputTokens();
		if (nbTokens > nbCap) {
			return {
				content:
					`Notebook content (${nbTokens} tokens) exceeds maximum allowed tokens (${nbCap}). ` +
					"It has too many/large cells to render at once; inspect specific cells with a shell command.",
				isError: true,
			};
		}
		// Record the RAW notebook for read-before-edit (NotebookEdit's staleness check
		// keys on path + mtime); store the raw JSON, not the rendered view.
		ctx.readFileState.set(stateKey(filePath), {
			content: raw,
			timestamp: Math.floor(stats.mtimeMs),
		});
		return {
			content:
				`Jupyter notebook: ${rendered.cellCount} cell(s)\n\n` +
				rendered.content,
		};
	}

	// Cap 1: total file size, only enforced when limit is omitted.
	// An explicit offset+limit is the sanctioned escape hatch for large files
	// (the reference's readFileInRange explicitly passes maxBytes = undefined
	// when limit is provided).
	if (limitInput === undefined && stats.size > MAX_FILE_SIZE_BYTES) {
		return {
			content:
				`File content (${formatKB(stats.size)}) exceeds maximum allowed size (${formatKB(MAX_FILE_SIZE_BYTES)}). ` +
				"Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.",
			// Recoverable via offset/limit: this is guidance, not a failure. A tool
			// error ([tool error] on the wire) tends to make the model abandon Read
			// instead of retrying a smaller slice.
			isError: false,
		};
	}

	// offset=0 and offset=1 both mean "start from the top" (reference behavior).
	const lineOffset = offsetInput === 0 ? 0 : (offsetInput ?? 1) - 1;
	const limitLines = limitInput ?? Number.POSITIVE_INFINITY;

	// Streaming path for files over 10 MB with an explicit limit.
	if (stats.size > FAST_PATH_MAX_SIZE) {
		return readTextStreaming(
			filePath,
			stats.mtimeMs,
			ctx,
			lineOffset,
			limitLines,
			offsetInput,
		);
	}

	// Fast path: read the whole file into memory (async, no event-loop block).
	let buffer: Buffer;
	try {
		buffer = await readFile(filePath);
	} catch (err: unknown) {
		return {
			content: `Error reading file: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
	// UTF-16LE read as utf8 would turn its 0x00 high bytes into NULs the binary guard rejects.
	const encoding = detectBufferEncoding(buffer);
	let content = buffer.toString(encoding);

	// Strip leading BOM (Node keeps it on decode for both utf8 and utf16le).
	if (content.charCodeAt(0) === 0xfeff) {
		content = content.slice(1);
	}

	// Empty file: record and return a warning (not an error).
	if (content.length === 0) {
		ctx.readFileState.set(stateKey(filePath), {
			content: "",
			timestamp: Math.floor(stats.mtimeMs),
		});
		return {
			content:
				"<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
		};
	}

	// Binary guard: a NUL byte means this is not a text file.
	if (content.includes(String.fromCharCode(0))) {
		return {
			content: `Error: Cannot read binary file as text: ${filePath}`,
			isError: true,
		};
	}

	// Split into lines, stripping CRLF.
	const lines = content.split(/\r?\n/);
	// A file's final newline terminates the last line; the split then yields a
	// trailing "" that is NOT a real line. Drop it so numbering matches cat -n
	// ("a\nb\nc\n" is 3 lines, not 4 with an empty line 4). A genuine empty interior
	// line is unaffected (only the single trailing "" is removed).
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

	// Offset past EOF: warning (not error), but still record the read.
	if (lineOffset >= lines.length) {
		ctx.readFileState.set(stateKey(filePath), {
			content: content.replaceAll("\r\n", "\n"),
			timestamp: Math.floor(stats.mtimeMs),
		});
		return {
			content:
				`<system-reminder>Warning: the file exists but is shorter than the provided offset (${offsetInput ?? 1}). ` +
				`The file has ${lines.length} lines.</system-reminder>`,
		};
	}

	const selected =
		limitLines === Number.POSITIVE_INFINITY
			? lines.slice(lineOffset)
			: lines.slice(lineOffset, lineOffset + limitLines);

	// Cap 2: output tokens, checked on the selected slice.
	const tokens = estimateTokens(selected.join("\n"));
	const cap = maxOutputTokens();
	if (tokens > cap) {
		return {
			content:
				`File content (${tokens} tokens) exceeds maximum allowed tokens (${cap}). ` +
				"Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.",
			// Recoverable via offset/limit: this is guidance, not a failure. A tool
			// error ([tool error] on the wire) tends to make the model abandon Read
			// instead of retrying a smaller slice.
			isError: false,
		};
	}

	// Line-number prefix: compact "<n>\t<line>" form (cat -n style).
	const result = selected
		.map((line, i) => `${lineOffset + i + 1}\t${line}`)
		.join("\n");

	// Record the FULL normalized content (not just the slice) for read-before-edit.
	ctx.readFileState.set(stateKey(filePath), {
		content: content.replaceAll("\r\n", "\n"),
		timestamp: Math.floor(stats.mtimeMs),
	});

	if (!ctx.readRangeState) ctx.readRangeState = new Set<string>();
	const rangeKey = `${stateKey(filePath)}:${Math.floor(stats.mtimeMs)}:${lineOffset}:${limitLines}`;
	if (result.length >= MIN_DEDUP_CHARS && ctx.readRangeState.has(rangeKey) && !process.env.SVELKA_NO_READ_DEDUP) {
		const startLine = lineOffset + 1;
		const endLine = limitLines === Number.POSITIVE_INFINITY ? lines.length : Math.min(lines.length, lineOffset + limitLines);
		return {
			content: `[File content unchanged since previous read: ${basename(filePath)} (lines ${startLine}-${endLine}, ${lines.length} lines total). Full content is already present in conversation history above.]`,
		};
	}
	ctx.readRangeState.add(rangeKey);

	return { content: result };
}

// ── Tool export ───────────────────────────────────────────────────────────────

export const readTool: Tool = {
	name: "Read",
	description:
		"Reads a file from the local filesystem. " +
		'Returns file content with 1-based line numbers prefixed ("<n>\\t<line>"). ' +
		"Use offset (1-based line number to start from) and limit (number of lines) to read a slice of a large file. " +
		"Records the read into session state so edit tools can enforce read-before-edit. " +
		"Always use absolute paths. Jupyter notebooks (.ipynb) are rendered cell-by-cell with outputs. " +
		"Images and PDFs are read via a vision model fallback (Gemini or NVIDIA NIM). " +
		`Also resolves internal URI schemes in file_path (${URI_SCHEMES}): ` +
		"agent://<id> returns a spawned sub-agent's last output, agent://<id>/<dotted.path> " +
		"extracts a field when that output is JSON; mcp://<server>/<resource-uri> reads an MCP resource.",
	inputSchema: {
		type: "object",
		properties: {
			file_path: {
				type: "string",
				description: "Absolute path to the file to read.",
			},
			offset: {
				type: "integer",
				minimum: 0,
				description:
					"1-based line number to start reading from (0 and 1 both start at the top). " +
					"Only provide if the file is too large to read at once.",
			},
			limit: {
				type: "integer",
				minimum: 1,
				description:
					"Number of lines to read. Only provide if the file is too large to read at once.",
			},
		},
		required: ["file_path"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	zeusEligible: true,
	execute: executeRead,
};
