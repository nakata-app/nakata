// edit.ts, Svelka Edit tool
//
// Faithful port of svelka src/tools/edit.ts + src/tools/shared/edit-utils.ts
// (+ encoding.ts + path-suggest.ts + file-state.ts helpers inlined).
//
// SDK/TUI/LSP/telemetry/GrowthBook/team-mem coupling all stripped.
// Pure node:fs + node:path + node:os, no new npm deps.
//
// Preserved behaviors:
//   • read-before-edit: file must exist in ctx.readFileState
//   • staleness: if mtime advanced since read AND content changed, refuse
//   • uniqueness: non-unique old_string refused unless replace_all
//   • quote normalization: curly↔straight match; new_string re-acquires file style
//   • safe replace: $& / $1 / $$ in new_string are literal (fn-based replace)
//   • file creation: empty old_string on missing/empty file
//   • CRLF preservation + encoding detection (UTF-16LE BOM)
//   • trailing-newline strip on deletion

import { readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  sep,
} from "node:path";
import { detectBufferEncoding, expandToolPath, freshReadError, recordFileState } from "./file-state.ts";
import { withDiagnostics } from "./lsp-diagnostics.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 1 GiB, backstop against OOM (the Read tool's own cap is the practical gate). */
const MAX_EDIT_FILE_SIZE = 1024 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Path helpers (port of shared/path-suggest.ts; file-state helpers live in ./file-state.ts)
// ---------------------------------------------------------------------------

/**
 * Find a same-basename file with a different extension in the same dir.
 * Returns just the filename, not the full path.
 */
function findSimilarFile(filePath: string): string | undefined {
  try {
    const dir = dirname(filePath);
    const base = basename(filePath, extname(filePath));
    const files = readdirSync(dir);
    return files.find(
      (f) => basename(f, extname(f)) === base && join(dir, f) !== filePath,
    );
  } catch {
    return undefined;
  }
}

/**
 * Suggest a corrected path when the model built /parent/x/y but the real
 * file is /parent/<repo>/x/y ("dropped repo folder" pattern).
 */
function suggestPathUnderCwd(
  requestedPath: string,
  cwd: string,
): string | undefined {
  let resolvedCwd = cwd;
  try {
    resolvedCwd = realpathSync(cwd);
  } catch {
    // use as-is
  }
  const cwdParent = dirname(resolvedCwd);

  let resolvedPath = requestedPath;
  try {
    const resolvedDir = realpathSync(dirname(requestedPath));
    resolvedPath = join(resolvedDir, basename(requestedPath));
  } catch {
    // parent dir doesn't exist, use the original path
  }

  const cwdParentPrefix = cwdParent === sep ? sep : cwdParent + sep;
  if (
    !resolvedPath.startsWith(cwdParentPrefix) ||
    resolvedPath.startsWith(resolvedCwd + sep) ||
    resolvedPath === resolvedCwd
  ) {
    return undefined;
  }

  // Relative path from the cwd's parent, then re-join under cwd.
  const relFromParent = resolvedPath.slice(cwdParent.length + 1);
  const correctedPath = join(resolvedCwd, relFromParent);
  try {
    statSync(correctedPath);
    return correctedPath;
  } catch {
    return undefined;
  }
}

function didYouMeanSuffix(requestedPath: string, cwd: string): string {
  const cwdSuggestion = suggestPathUnderCwd(requestedPath, cwd);
  if (cwdSuggestion) return ` Did you mean ${cwdSuggestion}?`;
  const similar = findSimilarFile(requestedPath);
  if (similar) return ` Did you mean ${similar}?`;
  return "";
}

// ---------------------------------------------------------------------------
// Quote normalization (port of shared/edit-utils.ts)
// ---------------------------------------------------------------------------

const LEFT_SINGLE_CURLY = "‘"; // '
const RIGHT_SINGLE_CURLY = "’"; // '
const LEFT_DOUBLE_CURLY = "“"; // "
const RIGHT_DOUBLE_CURLY = "”"; // "

function normalizeQuotes(str: string): string {
  return str
    .replaceAll(LEFT_SINGLE_CURLY, "'")
    .replaceAll(RIGHT_SINGLE_CURLY, "'")
    .replaceAll(LEFT_DOUBLE_CURLY, '"')
    .replaceAll(RIGHT_DOUBLE_CURLY, '"');
}

/**
 * Find the actual substring in fileContent matching searchString,
 * accounting for curly↔straight quote differences.
 * Returns the exact bytes as they appear in the file, or null.
 */
function findActualString(
  fileContent: string,
  searchString: string,
): string | null {
  // Exact match first, the common case.
  if (fileContent.includes(searchString)) return searchString;

  // Retry with quotes normalized on both sides.
  const normalizedSearch = normalizeQuotes(searchString);
  const normalizedFile = normalizeQuotes(fileContent);

  const idx = normalizedFile.indexOf(normalizedSearch);
  if (idx !== -1) {
    // Quote chars are 1:1 in length under normalization.
    return fileContent.substring(idx, idx + searchString.length);
  }
  return null;
}

function isOpeningContext(chars: string[], index: number): boolean {
  if (index === 0) return true;
  const prev = chars[index - 1];
  return (
    prev === " " ||
    prev === "\t" ||
    prev === "\n" ||
    prev === "\r" ||
    prev === "(" ||
    prev === "[" ||
    prev === "{" ||
    prev === "\u2014" || // em dash
    prev === "\u2013" // en dash
  );
}

function applyCurlyDoubleQuotes(str: string): string {
  const chars = [...str];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '"') {
      out.push(
        isOpeningContext(chars, i) ? LEFT_DOUBLE_CURLY : RIGHT_DOUBLE_CURLY,
      );
    } else {
      out.push(chars[i] as string);
    }
  }
  return out.join("");
}

function applyCurlySingleQuotes(str: string): string {
  const chars = [...str];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "'") {
      const prev = i > 0 ? chars[i - 1] : undefined;
      const next = i < chars.length - 1 ? chars[i + 1] : undefined;
      const prevIsLetter = prev !== undefined && /\p{L}/u.test(prev);
      const nextIsLetter = next !== undefined && /\p{L}/u.test(next);
      if (prevIsLetter && nextIsLetter) {
        out.push(RIGHT_SINGLE_CURLY); // contraction apostrophe
      } else {
        out.push(
          isOpeningContext(chars, i) ? LEFT_SINGLE_CURLY : RIGHT_SINGLE_CURLY,
        );
      }
    } else {
      out.push(chars[i] as string);
    }
  }
  return out.join("");
}

/**
 * When old_string matched only after quote normalization, re-apply the
 * file's curly style to new_string so the edit preserves typography.
 */
function preserveQuoteStyle(
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  if (oldString === actualOldString) return newString;

  const hasDouble =
    actualOldString.includes(LEFT_DOUBLE_CURLY) ||
    actualOldString.includes(RIGHT_DOUBLE_CURLY);
  const hasSingle =
    actualOldString.includes(LEFT_SINGLE_CURLY) ||
    actualOldString.includes(RIGHT_SINGLE_CURLY);

  if (!hasDouble && !hasSingle) return newString;

  let result = newString;
  if (hasDouble) result = applyCurlyDoubleQuotes(result);
  if (hasSingle) result = applyCurlySingleQuotes(result);
  return result;
}

// ---------------------------------------------------------------------------
// Core edit logic (port of shared/edit-utils.ts, applyEditToFile)
// ---------------------------------------------------------------------------

/**
 * Apply a single string-replacement edit to file content.
 *
 * Subtleties preserved from the reference:
 *  1. The replacement is passed as a function so $& / $1 / $$ in new_string
 *     are inserted literally (not interpreted as regex back-references).
 *  2. When deleting (new_string === "") and the target is not newline-terminated
 *     but the file has `old_string + "\n"`, the trailing newline is stripped too
 *     so a deleted line doesn't leave a blank line behind.
 */
function applyEditToFile(
  originalContent: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): string {
  const replace = (content: string, search: string, value: string): string =>
    replaceAll
      ? content.replaceAll(search, () => value)
      : content.replace(search, () => value);

  if (newString !== "") {
    return replace(originalContent, oldString, newString);
  }

  const stripTrailingNewline =
    !oldString.endsWith("\n") && originalContent.includes(`${oldString}\n`);

  if (!stripTrailingNewline) {
    return replace(originalContent, oldString, newString);
  }
  // Deletion with a trailing-newline strip. For replace_all this must delete
  // EVERY occurrence: strip the line-terminated ones (oldString + "\n") first,
  // then remove any remaining occurrences NOT followed by a newline (mid-line).
  // Without the second pass, a delete-all left mid-line occurrences behind and
  // silently produced a file that still contained old_string.
  const afterNewlineStrip = replace(originalContent, `${oldString}\n`, newString);
  return replaceAll
    ? afterNewlineStrip.replaceAll(oldString, () => newString)
    : afterNewlineStrip;
}

/** Human-readable byte size for error messages. */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// ---------------------------------------------------------------------------
// Post-write state update
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

async function executeEdit(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResultData> {
  // Validate at runtime: inputs are not schema-checked before execute, so a model
  // that omits old_string/new_string (or sends a non-string) would otherwise throw
  // a raw TypeError from the cast below instead of a clean, model-readable error.
  if (
    typeof input.file_path !== "string" ||
    typeof input.old_string !== "string" ||
    typeof input.new_string !== "string"
  ) {
    return {
      content:
        "Edit requires string file_path, old_string, and new_string arguments.",
      isError: true,
    };
  }
  const file_path = input.file_path;
  const replaceAll = (input.replace_all as boolean | undefined) ?? false;

  // Normalize CRLF in both match and replacement text to the LF space used
  // internally. CRLF is restored on write when the original file had it.
  const old_string = input.old_string.replaceAll("\r\n", "\n");
  const new_string = input.new_string.replaceAll("\r\n", "\n");

  // No-op guard.
  if (old_string === new_string) {
    return {
      content:
        "No changes to make: old_string and new_string are exactly the same.",
      isError: true,
    };
  }

  const absoluteFilePath = expandToolPath(file_path, ctx.cwd);

  // Stat (pre-read). Tolerate ENOENT, that's the file-creation path.
  let stats: import("node:fs").Stats | undefined;
  try {
    stats = await stat(absoluteFilePath);
  } catch {
    stats = undefined;
  }
  const fileExists = stats !== undefined;

  if (fileExists && stats?.isDirectory()) {
    return {
      content: `Error: Path is a directory, not a file: ${absoluteFilePath}`,
      isError: true,
    };
  }
  if (fileExists && stats && stats.size > MAX_EDIT_FILE_SIZE) {
    return {
      content: `File is too large to edit (${formatFileSize(stats.size)}). Maximum editable file size is ${formatFileSize(MAX_EDIT_FILE_SIZE)}.`,
      isError: true,
    };
  }

  // Read current content from disk, detect encoding + CRLF presence.
  let rawContent: string | null = null;
  let encoding: BufferEncoding = "utf8";
  if (fileExists) {
    try {
      const buffer = await readFile(absoluteFilePath);
      encoding = detectBufferEncoding(buffer);
      rawContent = buffer.toString(encoding);
    } catch (err: unknown) {
      return {
        content: `Error reading file: ${
          err instanceof Error ? err.message : String(err)
        }`,
        isError: true,
      };
    }
  }
  const hadCRLF = rawContent?.includes("\r\n") ?? false;
  const fileContent =
    rawContent === null ? null : rawContent.replaceAll("\r\n", "\n");

  // Binary guard, never corrupt a binary file.
  if (fileContent?.includes(String.fromCharCode(0))) {
    return {
      content: `Error: Cannot edit binary file as text: ${absoluteFilePath}`,
      isError: true,
    };
  }

  // ── File creation (empty old_string) ──────────────────────────────────────
  if (old_string === "") {
    if (fileContent === null) {
      // File doesn't exist yet, create it (with parent dirs).
      try {
        await mkdir(dirname(absoluteFilePath), { recursive: true });
        await writeFile(absoluteFilePath, new_string, "utf-8");
      } catch (err: unknown) {
        return {
          content: `Error creating file: ${
            err instanceof Error ? err.message : String(err)
          }`,
          isError: true,
        };
      }
      await recordFileState(ctx, absoluteFilePath, new_string);
      ctx.undoLog?.record({
        path: absoluteFilePath,
        before: null, // file did not exist → undo deletes it
        after: new_string,
        tool: "Edit",
      });
      return withDiagnostics(
        ctx,
        absoluteFilePath,
        new_string,
        `The file ${absoluteFilePath} has been updated successfully.`,
      );
    }
    if (fileContent.trim() !== "") {
      return {
        content: "Cannot create new file - file already exists.",
        isError: true,
      };
    }
    // Existing empty file → fill it.
    try {
      await writeFile(absoluteFilePath, new_string, "utf-8");
    } catch (err: unknown) {
      return {
        content: `Error writing file: ${
          err instanceof Error ? err.message : String(err)
        }`,
        isError: true,
      };
    }
    await recordFileState(ctx, absoluteFilePath, new_string);
    ctx.undoLog?.record({
      path: absoluteFilePath,
      before: "", // empty file → undo empties it
      after: new_string,
      tool: "Edit",
    });
    return withDiagnostics(
      ctx,
      absoluteFilePath,
      new_string,
      `The file ${absoluteFilePath} has been updated successfully.`,
    );
  }

  // From here old_string is non-empty → the file must exist.
  if (fileContent === null) {
    return {
      content: `File does not exist. Note: your current working directory is ${ctx.cwd}.${didYouMeanSuffix(absoluteFilePath, ctx.cwd)}`,
      isError: true,
    };
  }

  // Notebook guard, the dedicated NotebookEdit tool handles .ipynb structure.
  if (absoluteFilePath.endsWith(".ipynb")) {
    return {
      content:
        "File is a Jupyter Notebook. Use the NotebookEdit tool to edit this file.",
      isError: true,
    };
  }

  // ── Read-before-edit + staleness ──────────────────────────────────────────
  const lastWriteTime = stats ? Math.floor(stats.mtimeMs) : 0;
  const readError = freshReadError(ctx, absoluteFilePath, {
    content: fileContent,
    mtimeMs: lastWriteTime,
  });
  if (readError) return { content: readError, isError: true };

  // ── Locate the string (quote-normalization aware) ─────────────────────────
  const actualOldString = findActualString(fileContent, old_string);
  if (!actualOldString) {
    return {
      content: `String to replace not found in file.\nString: ${old_string}`,
      isError: true,
    };
  }

  // ── Uniqueness check ──────────────────────────────────────────────────────
  const matches = fileContent.split(actualOldString).length - 1;
  if (matches > 1 && !replaceAll) {
    return {
      content: `Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${old_string}`,
      isError: true,
    };
  }

  // ── Apply ─────────────────────────────────────────────────────────────────
  const actualNewString = preserveQuoteStyle(
    old_string,
    actualOldString,
    new_string,
  );
  const updatedFile = applyEditToFile(
    fileContent,
    actualOldString,
    actualNewString,
    replaceAll,
  );

  // ── Write (restore CRLF + original encoding) ──────────────────────────────
  const toWrite = hadCRLF ? updatedFile.replaceAll("\n", "\r\n") : updatedFile;
  try {
    await writeFile(absoluteFilePath, toWrite, encoding);
  } catch (err: unknown) {
    return {
      content: `Error writing file: ${
        err instanceof Error ? err.message : String(err)
      }`,
      isError: true,
    };
  }

  // Invalidate stale writes: record post-write content + new mtime.
  await recordFileState(ctx, absoluteFilePath, updatedFile);

  // ── Undo log ─────────────────────────────────────────────────────────────
  // Record the pre-edit content so /undo can restore it. fileContent is the
  // LF-normalized pre-edit content (never null here — file must exist).
  ctx.undoLog?.record({
    path: absoluteFilePath,
    before: fileContent,
    after: updatedFile,
    tool: "Edit",
  });

  if (replaceAll) {
    return withDiagnostics(
      ctx,
      absoluteFilePath,
      updatedFile,
      `The file ${absoluteFilePath} has been updated. All occurrences were successfully replaced.`,
    );
  }
  return withDiagnostics(
    ctx,
    absoluteFilePath,
    updatedFile,
    `The file ${absoluteFilePath} has been updated successfully.`,
  );
}

// ---------------------------------------------------------------------------
// Tool export
// ---------------------------------------------------------------------------

export const editTool: Tool = {
  name: "Edit",
  description:
    "Performs exact string replacement in a file. " +
    "You must Read the file first; the edit will error otherwise. " +
    "old_string must match the file exactly (including indentation and whitespace) and be unique. " +
    "Use replace_all: true to replace every occurrence. " +
    "An empty old_string on a non-existent (or empty) path creates/fills the file.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the file to modify.",
      },
      old_string: {
        type: "string",
        description:
          "The text to replace (must match exactly, including whitespace and indentation). " +
          "Pass an empty string to create a new file or fill an empty file.",
      },
      new_string: {
        type: "string",
        description: "The replacement text (must differ from old_string).",
      },
      replace_all: {
        type: "boolean",
        description:
          "When true, replace every occurrence of old_string. Default false (unique-match enforcement).",
      },
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  },
  readOnly: false,
  // Write-enabled: a Zeus worker whose profile lists "Edit" may modify files.
  zeusEligible: true,
  execute: executeEdit,
};
