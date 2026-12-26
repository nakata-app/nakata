// Svelka ls tool, list a directory (one level), files + dirs, optional ignore globs.
//
// Behavior:
//   • `path` must be an absolute directory path (required).
//   • `ignore` is an optional array of glob patterns (e.g. ["*.log", "node_modules"]).
//     Patterns are matched against each ENTRY NAME (not the full path), so
//     "*.log" matches "foo.log" at any depth one level into `path`.
//     A pattern containing a "/" is matched against the relative path from `path`
//     instead, enabling "dist/**" style ignores.
//   • Output is a formatted listing: one entry per line, dirs suffixed with "/",
//     sorted case-insensitively: directories first, then files, both alphabetical.
//   • Hidden entries (dot-prefixed) ARE included by default, consistent with the
//     glob tool's default (hidden files included).
//   • Symlinks are listed as files (lstat, no follow); their target is not resolved.
//   • readOnly: true (no filesystem mutations).
//
// No npm deps beyond node built-ins. Glob matching uses a local minimalistic
// glob-to-regex converter (handles *, **, ?, [...], sufficient for ignore patterns).

import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { homedir } from "node:os";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ---------------------------------------------------------------------------
// Minimal glob-to-regex (no deps). Supports: *, **, ?, [abc], [!abc].
// ---------------------------------------------------------------------------

function globToRegex(pattern: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // ** matches anything including slashes
        re += ".*";
        i += 2;
        // skip trailing slash after **, e.g. "**/foo"
        if (pattern[i] === "/") i++;
      } else {
        // * matches anything except slash
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "[") {
      // Character class, copy verbatim until ]
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) {
        re += "\\[";
        i++;
      } else {
        let cls = pattern.slice(i, close + 1);
        // [!...] → [^...] in regex
        if (cls[1] === "!") cls = "[^" + cls.slice(2);
        re += cls;
        i = close + 1;
      }
    } else {
      // Escape regex metacharacters
      re += ch.replace(/[.+^${}()|\\]/g, "\\$&");
      i++;
    }
  }
  return new RegExp("^" + re + "$");
}

/** Returns true if entryName or relPath matches ANY of the ignore patterns. */
function isIgnored(entryName: string, relPath: string, patterns: RegExp[]): boolean {
  for (const re of patterns) {
    if (re.test(entryName) || re.test(relPath)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path expansion (mirrors expandPath, no external dep).
// ---------------------------------------------------------------------------

function expandPath(p: string, cwd: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (isAbsolute(p)) return normalize(p);
  return normalize(join(cwd, p));
}

// ---------------------------------------------------------------------------
// Input schema (JSON Schema literal, sent to model verbatim).
// ---------------------------------------------------------------------------

const inputSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description:
        "Absolute path of the directory to list. " +
        "Relative paths are resolved against the session working directory. " +
        "Tilde (~) is expanded to the home directory.",
    },
    ignore: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional list of glob patterns to exclude from the listing. " +
        'Matched against each entry name (e.g. "*.log", "node_modules", ".git"). ' +
        "Patterns with a forward slash are matched against the relative path.",
    },
  },
  required: ["path"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Tool implementation.
// ---------------------------------------------------------------------------

export const lsTool: Tool = {
  // MUST be "LS" (not "ls"): the permission engine special-cases this exact name
  // as an always-permitted search tool and for path-deny matching. A lowercase
  // name silently voids every LS path-deny rule.
  name: "LS",
  description:
    "List the files and directories inside a given directory (one level deep, not recursive). " +
    "Returns a formatted listing with directories marked with a trailing slash. " +
    "Directories appear first, then files, both sorted alphabetically (case-insensitive). " +
    "Hidden entries (dot-prefix) are included. " +
    "Use the `ignore` parameter to exclude entries matching glob patterns.",
  inputSchema,
  readOnly: true,
  concurrencySafe: true,

  async execute(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResultData> {
    // --- validate `path` ---
    const rawPath = input["path"];
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      return {
        content: 'ls: "path" is required and must be a non-empty string.',
        isError: true,
      };
    }

    const absPath = expandPath(rawPath.trim(), ctx.cwd);

    // Verify the path exists and is a directory.
    let fileStat: import("node:fs").Stats;
    try {
      // stat (follows symlinks) so a symlink-to-directory is a valid target,
      // consistent with readdir below which also follows it.
      fileStat = await stat(absPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: `ls: cannot access '${rawPath}': ${msg}`,
        isError: true,
      };
    }

    if (!fileStat.isDirectory()) {
      return {
        content: `ls: '${rawPath}' is not a directory.`,
        isError: true,
      };
    }

    // --- validate `ignore` ---
    const rawIgnore = input["ignore"];
    const ignorePatterns: RegExp[] = [];
    if (rawIgnore !== undefined) {
      if (!Array.isArray(rawIgnore)) {
        return {
          content: 'ls: "ignore" must be an array of strings.',
          isError: true,
        };
      }
      for (const p of rawIgnore) {
        if (typeof p !== "string") {
          return {
            content: 'ls: each entry in "ignore" must be a string.',
            isError: true,
          };
        }
        try {
          ignorePatterns.push(globToRegex(p));
        } catch {
          return {
            content: `ls: invalid ignore pattern: "${p}"`,
            isError: true,
          };
        }
      }
    }

    // --- read directory ---
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(absPath, { withFileTypes: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: `ls: cannot read directory '${rawPath}': ${msg}`,
        isError: true,
      };
    }

    // --- filter + classify ---
    const dirs: string[] = [];
    const files: string[] = [];

    for (const entry of entries) {
      const name = entry.name;
      // Filter agent internal metadata dirs from directory listings unless explicitly inspecting them
      if (
        (name === ".svelka" || name === ".nakata") &&
        !absPath.endsWith(".svelka") &&
        !absPath.endsWith(".nakata")
      ) {
        continue;
      }
      const relPath = entry.isDirectory() ? `${name}/` : name;
      if (ignorePatterns.length > 0 && isIgnored(name, relPath, ignorePatterns)) {
        continue;
      }
      // Treat symlinks as files (lstat; no follow, consistent with glob tool).
      if (entry.isDirectory()) {
        dirs.push(name);
      } else {
        files.push(name);
      }
    }

    // --- sort (case-insensitive) ---
    const ci = (a: string, b: string) =>
      a.toLowerCase().localeCompare(b.toLowerCase());
    dirs.sort(ci);
    files.sort(ci);

    // --- format output ---
    if (dirs.length === 0 && files.length === 0) {
      return { content: `(empty directory: ${absPath})` };
    }

    const lines: string[] = [...dirs.map((d) => d + "/"), ...files];

    return { content: lines.join("\n") };
  },
};
