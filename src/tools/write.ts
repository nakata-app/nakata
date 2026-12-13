// write.ts, Svelka Write tool
// Writes/overwrites a file. Requires a prior Read for existing files
// (read-before-write via ctx.readFileState). Faithful port of
// src/tools/write.ts + FileWriteTool/FileWriteTool.ts, stripped of all
// TUI/analytics/LSP/VSCode coupling.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, } from "node:path";
import { detectBufferEncoding, expandToolPath, freshReadError, recordFileState } from "./file-state.ts";
import { withDiagnostics } from "./lsp-diagnostics.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ── Encoding detection ──────────────────────────────────────────────────────
// ── Path expansion ──────────────────────────────────────────────────────────
// Faithful to src/tools/shared/file-state.ts expandPath:
// expands ~ / ~/, resolves relative paths against cwd, normalizes segments.


// ── Execute ─────────────────────────────────────────────────────────────────

async function executeWrite(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResultData> {
  const rawPath = input["file_path"];
  const content = input["content"];

  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return { content: "file_path must be a non-empty string.", isError: true };
  }
  if (typeof content !== "string") {
    return { content: "content must be a string.", isError: true };
  }

  const filePath = expandToolPath(rawPath, ctx.cwd);

  // ── Detect existing content + encoding (single pass, sync) ──────────────
  // Faithful to write.ts lines 62-77: null on ENOENT, otherwise the
  // file's detected-encoding-decoded, CRLF-normalized prior content. We need
  // the encoding to preserve it on overwrite (avoid UTF-16LE → UTF-8 corruption).
  // Guard against OOM: the read-before-write check below reads the whole existing
  // file into memory. A huge file (or a symlink pointing at one) would exhaust the
  // heap. Cap at 1 GiB to match edit.ts's MAX_EDIT_FILE_SIZE. statSync follows the
  // symlink, so the size of the real target is what we check.
  try {
    const st = await stat(filePath);
    if (st.size > 1024 * 1024 * 1024) {
      return {
        content: `File is too large (${st.size} bytes) to overwrite safely via Write.`,
        isError: true,
      };
    }
  } catch {
    // ENOENT (new file) or a stat error, fall through; readFileSync handles it.
  }

  let oldContent: string | null = null;
  let encoding: BufferEncoding = "utf8";
  try {
    const buffer = await readFile(filePath);
    encoding = detectBufferEncoding(buffer);
    oldContent = buffer.toString(encoding).replaceAll("\r\n", "\n");
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") {
      // Real FS error (EISDIR, EACCES, …), surface it.
      return {
        content: `Error reading file: ${
          err instanceof Error ? err.message : String(err)
        }`,
        isError: true,
      };
    }
    // ENOENT → new file, skip read-before-write guard.
    oldContent = null;
  }

  // ── Read-before-write guard (existing files only) ────────────────────────
  // Faithful to validateInput lines 198-219 + call() critical section
  // lines 279-295. An EXISTING file must have been read in this session and
  // not been externally modified since.
  //
  // ToolContext.readFileState stores { content, timestamp } per the CONTRACT.
  // The CONTRACT has no isPartialView / offset / limit fields, so we only check
  // presence (was it read?) and mtime staleness with content fallback for
  // cloud-sync/Windows mtime-only touches (same logic as lines 283-294).
  if (oldContent !== null) {
    // Check mtime: if the disk is newer than our read timestamp, compare
    // content so mtime-only touches (cloud sync, antivirus) stay writable.
    let diskMtime = 0;
    try {
      diskMtime = Math.floor((await stat(filePath)).mtimeMs);
    } catch {
      // File vanished between the read above and now, proceed; the write
      // will fail or create it, which is fine.
    }
    const readError = freshReadError(ctx, filePath, {
      content: oldContent,
      mtimeMs: diskMtime,
    });
    if (readError) return { content: readError, isError: true };
  }

  // ── Write ────────────────────────────────────────────────────────────────
  try {
    // Create parent directories if needed (faithful to mkdirSync call).
    await mkdir(dirname(filePath), { recursive: true });

    // Write in the file's detected encoding, content verbatim (no line-ending
    // rewrite). Faithful to writeTextContent(path, content, enc, 'LF').
    await writeFile(filePath, content, encoding);
  } catch (err: unknown) {
    return {
      content: `Error writing file: ${
        err instanceof Error ? err.message : String(err)
      }`,
      isError: true,
    };
  }

  // ── Update readFileState so subsequent edits don't see a stale entry ─────
  // Faithful to lines 141-152 + reference FileWriteTool call() lines 332-338.
  // Record the write so a later Edit tool's staleness check sees this write
  // as the last known state without requiring an explicit re-read.
  await recordFileState(ctx, filePath, content);

  // ── Undo log ─────────────────────────────────────────────────────────────
  // Record the pre-write content so /undo can restore it. oldContent is null
  // for a brand-new file (undo = delete it). Absent undoLog → skip silently.
  ctx.undoLog?.record({
    path: filePath,
    before: oldContent,
    after: content,
    tool: "Write",
  });

  // ── Result message ───────────────────────────────────────────────────────
  // existing file (incl. an empty one) → "updated"; brand-new file → "created".
  // oldContent is null ONLY for a new file; "" means an existing empty file.
  const message =
    oldContent !== null
      ? `The file ${filePath} has been updated successfully.`
      : `File created successfully at: ${filePath}`;
  return withDiagnostics(ctx, filePath, content, message);
}

// ── Tool export ──────────────────────────────────────────────────────────────

export const writeTool: Tool = {
  name: "Write",
  description:
    "Writes a file to the local filesystem, overwriting if one exists. " +
    "Creates parent directories automatically. " +
    "Requires the file to have been read in this session before overwriting an existing file. " +
    "Always use absolute paths.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description:
          "The absolute path to the file to write (must be absolute, not relative).",
      },
      content: {
        type: "string",
        description: "The content to write to the file.",
      },
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  },
  readOnly: false,
  // Write-enabled: a Zeus worker whose profile lists "Write" may create/overwrite files.
  zeusEligible: true,
  execute: executeWrite,
};
