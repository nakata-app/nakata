// MultiEdit tool, apply multiple sequential edits to one file atomically.
//
// Faithful port of svelka edit semantics (src/tools/edit.ts +
// src/tools/shared/edit-utils.ts + src/tools/shared/encoding.ts +
// src/tools/shared/file-state.ts), adapted to the Svelka Tool contract
// (src/tools/types.ts). All edits are applied in-memory in order;
// the file is written exactly once at the end. Any single edit failure
// aborts the whole batch (atomic: no partial write).
//
// Behaviors preserved from the reference:
//   • read-before-edit: ctx.readFileState must have an entry for the file.
//   • staleness: if mtime advanced since the read, refuse (with full-read
//     content-compare fallback to dodge cloud-sync false positives).
//   • uniqueness: a non-unique old_string refuses unless replace_all.
//   • quote normalization: curly ↔ straight quotes match;
//     new_string re-acquires the file's curly style.
//   • safe replace: $& / $1 / $$ in new_string are inserted literally.
//   • CRLF preservation: if the file used CRLF, the output does too.
//   • encoding: UTF-16LE BOM is detected and preserved; everything else
//     is UTF-8.
//   • readFileState update: after the write the map entry is refreshed so
//     a follow-up edit this session does not trigger a false staleness error.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, } from "node:path";
import { detectBufferEncoding, expandToolPath, freshReadError, recordFileState } from "./file-state.ts";
import { withDiagnostics } from "./lsp-diagnostics.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ── Path helpers (ported from shared/file-state.ts) ──────────────────────────


// ── Curly-quote normalization (ported from shared/edit-utils.ts) ─────────────

const LEFT_SINGLE = "‘"; // '
const RIGHT_SINGLE = "’"; // '
const LEFT_DOUBLE = "“"; // "
const RIGHT_DOUBLE = "”"; // "

function normalizeQuotes(str: string): string {
  return str
    .replaceAll(LEFT_SINGLE, "'")
    .replaceAll(RIGHT_SINGLE, "'")
    .replaceAll(LEFT_DOUBLE, '"')
    .replaceAll(RIGHT_DOUBLE, '"');
}

/**
 * Find the actual substring in `fileContent` matching `searchString`,
 * accounting for curly ↔ straight quote differences. Returns the exact
 * bytes as they appear in the file, or null.
 */
function findActualString(
  fileContent: string,
  searchString: string,
): string | null {
  if (fileContent.includes(searchString)) return searchString;

  const normalizedSearch = normalizeQuotes(searchString);
  const normalizedFile = normalizeQuotes(fileContent);
  const idx = normalizedFile.indexOf(normalizedSearch);
  if (idx !== -1) {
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
    prev === "\u2014" ||
    prev === "\u2013"
  );
}

function applyCurlyDoubleQuotes(str: string): string {
  const chars = [...str];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '"') {
      out.push(isOpeningContext(chars, i) ? LEFT_DOUBLE : RIGHT_DOUBLE);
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
        out.push(RIGHT_SINGLE); // apostrophe / contraction
      } else {
        out.push(isOpeningContext(chars, i) ? LEFT_SINGLE : RIGHT_SINGLE);
      }
    } else {
      out.push(chars[i] as string);
    }
  }
  return out.join("");
}

function preserveQuoteStyle(
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  if (oldString === actualOldString) return newString;

  const hasDouble =
    actualOldString.includes(LEFT_DOUBLE) ||
    actualOldString.includes(RIGHT_DOUBLE);
  const hasSingle =
    actualOldString.includes(LEFT_SINGLE) ||
    actualOldString.includes(RIGHT_SINGLE);

  if (!hasDouble && !hasSingle) return newString;

  let result = newString;
  if (hasDouble) result = applyCurlyDoubleQuotes(result);
  if (hasSingle) result = applyCurlySingleQuotes(result);
  return result;
}

// ── Apply one edit to content (ported from shared/edit-utils.ts) ─────────────

/**
 * Apply a single old→new replacement to `content`.
 * Uses a function replacement so $& / $1 / $$ in new_string are literal.
 * When deleting (newString === ""), drops a trailing newline if present to
 * avoid leaving a blank line.
 */
function applyEditToContent(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  const replace = (base: string, search: string, value: string): string =>
    replaceAll
      ? base.replaceAll(search, () => value)
      : base.replace(search, () => value);

  if (newString !== "") {
    return replace(content, oldString, newString);
  }

  const stripTrailingNewline =
    !oldString.endsWith("\n") && content.includes(`${oldString}\n`);
  if (!stripTrailingNewline) {
    return replace(content, oldString, newString);
  }
  // replace_all delete must remove EVERY occurrence: strip line-terminated ones
  // (oldString + "\n") first, then any remaining mid-line occurrences. Without
  // the second pass, a delete-all silently left old_string in the file.
  const afterNewlineStrip = replace(content, `${oldString}\n`, newString);
  return replaceAll
    ? afterNewlineStrip.replaceAll(oldString, () => newString)
    : afterNewlineStrip;
}

// ── Input types ───────────────────────────────────────────────────────────────

interface SingleEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

interface MultiEditInput {
  file_path: string;
  edits: SingleEdit[];
}

// ── Validation helper ─────────────────────────────────────────────────────────

function isMultiEditInput(v: unknown): v is MultiEditInput {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o["file_path"] !== "string") return false;
  if (!Array.isArray(o["edits"])) return false;
  for (const e of o["edits"] as unknown[]) {
    if (typeof e !== "object" || e === null) return false;
    const ed = e as Record<string, unknown>;
    if (typeof ed["old_string"] !== "string") return false;
    if (typeof ed["new_string"] !== "string") return false;
  }
  return true;
}

// ── Core execute ─────────────────────────────────────────────────────────────

async function executeMultiEdit(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResultData> {
  if (!isMultiEditInput(input)) {
    return {
      content: "Invalid input: expected file_path (string) and edits (array).",
      isError: true,
    };
  }

  const { file_path, edits } = input;

  if (edits.length === 0) {
    return {
      content: "No edits provided.",
      isError: true,
    };
  }

  const absoluteFilePath = expandToolPath(file_path, ctx.cwd);

  // ── Stat ──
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

  // ── Read ──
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
  // Fold CRLF to LF for all matching/editing; we restore on write.
  const fileContent: string | null =
    rawContent === null ? null : rawContent.replaceAll("\r\n", "\n");

  // Binary guard.
  if (fileContent?.includes(String.fromCharCode(0))) {
    return {
      content: `Error: Cannot edit binary file as text: ${absoluteFilePath}`,
      isError: true,
    };
  }

  // MultiEdit does NOT support file creation (old_string === "" on a new file)
  // because the semantics of "multiple edits" on a non-existent file are
  // ambiguous. The caller should use the Write or Edit tool for that.
  if (fileContent === null) {
    return {
      content: `File does not exist: ${absoluteFilePath}. MultiEdit requires an existing file.`,
      isError: true,
    };
  }

  // Notebook guard.
  if (absoluteFilePath.endsWith(".ipynb")) {
    return {
      content: "File is a Jupyter Notebook. Use the NotebookEdit tool instead.",
      isError: true,
    };
  }

  // ── Read-before-edit + staleness ──
  const lastWriteTime = stats ? Math.floor(stats.mtimeMs) : 0;
  const readError = freshReadError(ctx, absoluteFilePath, {
    content: fileContent,
    mtimeMs: lastWriteTime,
  });
  if (readError) return { content: readError, isError: true };

  // ── Apply all edits sequentially in memory ────────────────────────────────
  // Normalize CRLF in each edit's strings so they match the LF-folded content.
  let workingContent = fileContent;

  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i] as SingleEdit;
    const old_string = ed.old_string.replaceAll("\r\n", "\n");
    const new_string = ed.new_string.replaceAll("\r\n", "\n");
    const replaceAll = ed.replace_all ?? false;

    // No-op guard.
    if (old_string === new_string) {
      return {
        content: `Edit ${i + 1}: old_string and new_string are identical, no change to make.`,
        isError: true,
      };
    }

    // Allow old_string === "" only for the first edit on an empty file.
    if (old_string === "") {
      if (workingContent.trim() !== "") {
        return {
          content: `Edit ${i + 1}: empty old_string on a non-empty file is not allowed in MultiEdit.`,
          isError: true,
        };
      }
      // Replace the entire (empty) file content.
      workingContent = new_string;
      continue;
    }

    // Quote-normalization-aware match.
    const actualOldString = findActualString(workingContent, old_string);
    if (!actualOldString) {
      return {
        content: `Edit ${i + 1}: string to replace not found in file.\nString: ${ed.old_string}`,
        isError: true,
      };
    }

    // Uniqueness check.
    const matches = workingContent.split(actualOldString).length - 1;
    if (matches > 1 && !replaceAll) {
      return {
        content:
          `Edit ${i + 1}: found ${matches} matches of the string to replace, ` +
          `but replace_all is false. Provide more context to uniquely identify ` +
          `the instance, or set replace_all: true.\nString: ${ed.old_string}`,
        isError: true,
      };
    }

    // Re-apply quote style to new_string when the file uses curly quotes.
    const actualNewString = preserveQuoteStyle(
      old_string,
      actualOldString,
      new_string,
    );

    workingContent = applyEditToContent(
      workingContent,
      actualOldString,
      actualNewString,
      replaceAll,
    );
  }

  // ── Write (restore CRLF + original encoding) ──────────────────────────────
  const toWrite = hadCRLF
    ? workingContent.replaceAll("\n", "\r\n")
    : workingContent;

  try {
    await mkdir(dirname(absoluteFilePath), { recursive: true });
    await writeFile(absoluteFilePath, toWrite, encoding);
  } catch (err: unknown) {
    return {
      content: `Error writing file: ${
        err instanceof Error ? err.message : String(err)
      }`,
      isError: true,
    };
  }

  // ── Update readFileState so follow-up edits don't trigger staleness ────────
  await recordFileState(ctx, absoluteFilePath, workingContent);

  // ── Undo log ─────────────────────────────────────────────────────────────
  // Record the pre-edit content so /undo can restore it. fileContent is the
  // LF-normalized pre-edit content (never null here — file must exist).
  ctx.undoLog?.record({
    path: absoluteFilePath,
    before: fileContent,
    after: workingContent,
    tool: "MultiEdit",
  });

  return withDiagnostics(
    ctx,
    absoluteFilePath,
    workingContent,
    `The file ${absoluteFilePath} has been updated successfully. ${edits.length} edit(s) applied.`,
  );
}

// ── Exported Tool ─────────────────────────────────────────────────────────────

export const multieditTool: Tool = {
  name: "MultiEdit",
  description:
    "Apply multiple sequential string-replacement edits to a single file " +
    "atomically. All edits run in-memory; the file is written only once at " +
    "the end. If any edit fails (string not found, ambiguous match, " +
    "staleness) the entire batch is aborted and the file is left unchanged. " +
    "You must Read the file first this session before calling MultiEdit. " +
    "Use the Edit tool for single-edit operations.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the file to modify.",
      },
      edits: {
        type: "array",
        description:
          "Ordered list of edits to apply. Each edit is applied to the " +
          "result of the previous one.",
        items: {
          type: "object",
          properties: {
            old_string: {
              type: "string",
              description:
                "The text to replace. Must match exactly (including " +
                "indentation and whitespace). Must be unique in the " +
                "current file state unless replace_all is true.",
            },
            new_string: {
              type: "string",
              description: "The replacement text.",
            },
            replace_all: {
              type: "boolean",
              description:
                "Replace every occurrence of old_string. Default false.",
            },
          },
          required: ["old_string", "new_string"],
          additionalProperties: false,
        },
        minItems: 1,
      },
    },
    required: ["file_path", "edits"],
    additionalProperties: false,
  },
  readOnly: false,
  // Write-enabled: a Zeus worker whose profile lists "MultiEdit" may modify files.
  zeusEligible: true,
  execute: executeMultiEdit,
};
