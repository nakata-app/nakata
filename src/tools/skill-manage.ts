import { unsafeSkillText, pinnedSkill } from "../skills/defense.ts";
import { lstatSync } from "node:fs";
// SkillManage tool — lets the MODEL author and maintain its own user skills.
//
// Until now svelka's /skills was a user-only slash command and the Skill tool
// was read-only, so the model could never persist its own procedural knowledge
// on demand (only the VERIFIED-episode learning path wrote skills).
//
// Actions:
//   create       — new skill (name + description + body), errors on collision
//   write        — full-body rewrite of an existing user skill (keeps desc)
//   patch        — targeted find-and-replace (fuzzy: whitespace/indent tolerant)
//   delete       — remove a user skill (requires confirmation field)
//   list         — list user skills
//
// Patch uses a whitespace-normalizing fuzzy match and returns a preview on
// no-match so the model can self-correct.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, isAbsolute, normalize, dirname } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { parseFrontmatter } from "../skills/loader.ts";
import type { Tool } from "./types.ts";

const NAME_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_BODY = 20_000;
const MAX_SUPPORT_FILE_BYTES = 1_048_576; // 1 MiB
const ALLOWED_SUBDIRS = new Set(["references", "templates", "scripts", "assets"]);

function userSkillsDir(): string {
  return join(nakataStateHome(runtimeHome()), "skills");
}

function skillFile(name: string): string {
  return join(userSkillsDir(), name, "SKILL.md");
}

function listUserSkills(): string[] {
  const root = userSkillsDir();
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => NAME_RE.test(name))
    .filter((name) => existsSync(join(root, name, "SKILL.md")));
}

function readBody(file: string): string {
  const text = readFileSync(file, "utf8");
  return parseFrontmatter(text).body;
}

function writeSkill(file: string, name: string, description: string, body: string): void {
  mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true, mode: 0o700 });
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    "utf8",
  );
}

/** Whitespace-insensitive matching so a model-provided old_string survives
 *  indentation / line-ending drift. Tokenizes both sides into non-whitespace
 *  words and finds the first run in the body whose word sequence equals the
 *  search's — returning the exact byte range so replacement stays precise. */
function tokenRangeMatch(
  body: string,
  oldString: string,
): { index: number; actual: string } | null {
  const words = oldString.split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  // Build the body as a list of word tokens with their byte offsets.
  const tokens: { word: string; start: number; end: number }[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i <= tokens.length - words.length; i++) {
    if (tokens.slice(i, i + words.length).every((t, k) => t.word === words[k])) {
      const start = tokens[i].start;
      const end = tokens[i + words.length - 1].end;
      return { index: start, actual: body.slice(start, end) };
    }
  }
  return null;
}

function doPatch(body: string, oldString: string, newString: string): { body: string; matched: boolean } {
  // Try exact single occurrence first.
  const exact = body.indexOf(oldString);
  if (exact !== -1 && body.indexOf(oldString, exact + 1) === -1) {
    return {
      body: body.slice(0, exact) + newString + body.slice(exact + oldString.length),
      matched: true,
    };
  }
  const fuzzy = tokenRangeMatch(body, oldString);
  if (fuzzy) {
    return {
      body: body.slice(0, fuzzy.index) + newString + body.slice(fuzzy.index + fuzzy.actual.length),
      matched: true,
    };
  }
  return { body, matched: false };
}

function describe(file: string): string {
  const text = readFileSync(file, "utf8");
  const { fields } = parseFrontmatter(text);
  return fields.description || "(no description)";
}

export const skillManageTool: Tool = {
  name: "SkillManage",
  description:
    "Create, rewrite, patch, or delete your own user skills (procedural memory). " +
    "Skills are reusable instruction bundles in ~/.nakata/skills/<name>/SKILL.md, " +
    "with optional supporting files under references/ templates/ scripts/ assets/. " +
    "Actions: create(name, description, body) | write(name, body) | " +
    "patch(name, old_string, new_string) | write_file(name, file_path, file_content) | " +
    "remove_file(name, file_path) | delete(name, confirm=true) | list(). " +
    "Use create after solving a non-trivial problem to persist the approach, " +
    "write_file to attach references/templates/scripts to a skill, patch to make " +
    "targeted edits without rewriting the whole body, and write to replace the full " +
    "body. Patching tolerates whitespace/indentation differences.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "write", "patch", "delete", "list", "write_file", "remove_file"],
        description: "The skill operation to perform.",
      },
      name: {
        type: "string",
        description: "Skill name (letters, digits, dash, underscore).",
      },
      description: {
        type: "string",
        description: "One-line purpose statement, used when listing skills (create only).",
      },
      body: {
        type: "string",
        description: "Full SKILL.md body text for create or write.",
      },
      old_string: {
        type: "string",
        description: "Text to find for a targeted patch.",
      },
      new_string: {
        type: "string",
        description: "Replacement text for a targeted patch.",
      },
      file_path: {
        type: "string",
        description: "Supporting-file path under references/ templates/ scripts/ assets/ (write_file/remove_file).",
      },
      file_content: {
        type: "string",
        description: "Content to write to the supporting file (write_file only).",
      },
      confirm: {
        type: "boolean",
        description: "Must be true to confirm an irreversible delete.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  readOnly: false,
  async execute(input, _ctx) {
    const action = String(input.action ?? "").trim();
    const name = String(input.name ?? "").trim();

    if (action === "list") {
      const names = listUserSkills();
      if (names.length === 0) {
        return { content: "SkillManage: no user skills yet." };
      }
      const lines = names.map((n) => {
        try {
          return `  ${n} — ${describe(skillFile(n)).slice(0, 60)}`;
        } catch {
          return `  ${n}`;
        }
      });
      return { content: `User skills (${names.length}):\n${lines.join("\n")}` };
    }

    if (!NAME_RE.test(name)) {
      return {
        content: `SkillManage: invalid skill name "${name}". Use only letters, digits, dash, underscore.`,
        isError: true,
      };
    }

    const file = skillFile(name);
    if (pinnedSkill(dirname(file)) || lstatSync(dirname(file), { throwIfNoEntry: false })?.isSymbolicLink() ||
        lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return { content: "SkillManage: protected skill, use a reviewed local update.", isError: true };
    }
    if ([input.description, input.body, input.file_content, input.new_string].some(x => typeof x === "string" && unsafeSkillText(x))) {
      return { content: "SkillManage: unsafe skill instructions.", isError: true };
    }

    if (action === "create") {
      if (!input.description || !input.body) {
        return {
          content: "SkillManage: create requires name, description, and body.",
          isError: true,
        };
      }
      if (existsSync(file)) {
        return {
          content: `SkillManage: skill "${name}" already exists (${file}). Use write to replace or patch to edit.`,
          isError: true,
        };
      }
      const body = String(input.body).slice(0, MAX_BODY);
      const description = String(input.description).trim().slice(0, 1024);
      writeSkill(file, name, description, body);
      return {
        content: `SkillManage: created skill "${name}" → ${file}. Add supporting files under references/ or templates/ if needed.`,
      };
    }

    if (!existsSync(file)) {
      return {
        content: `SkillManage: skill "${name}" has no user file at ${file}. Use action=create to make it.`,
        isError: true,
      };
    }

    if (action === "write") {
      if (!input.body) {
        return { content: "SkillManage: write requires body.", isError: true };
      }
      const description = describe(file);
      const body = String(input.body).slice(0, MAX_BODY);
      writeSkill(file, name, description, body);
      return {
        content: `SkillManage: rewrote skill "${name}" body (${body.length} chars) → ${file}.`,
      };
    }

    if (action === "patch") {
      const oldString = String(input.old_string ?? "");
      const newString = String(input.new_string ?? "");
      if (!oldString) {
        return { content: "SkillManage: patch requires old_string.", isError: true };
      }
      const current = readBody(file);
      const { body, matched } = doPatch(current, oldString, newString);
      if (!matched) {
        const preview = current.slice(0, 400) + (current.length > 400 ? "..." : "");
        return {
          content:
            `SkillManage: old_string not found in "${name}" body (tried exact + whitespace-tolerant).\n` +
            `Current body preview:\n${preview}`,
          isError: true,
        };
      }
      if (unsafeSkillText(body)) return { content: "SkillManage: unsafe patch.", isError: true };
      writeSkill(file, name, describe(file), body);
      return {
        content: `SkillManage: patched skill "${name}" (replaced ${oldString.length} chars with ${newString.length}).`,
      };
    }

    if (action === "delete") {
      if (input.confirm !== true) {
        return {
          content: `SkillManage: deleting "${name}" is irreversible. Pass confirm=true to proceed.`,
          isError: true,
        };
      }
      const dir = file.slice(0, file.lastIndexOf("/"));
      rmSync(dir, { recursive: true, force: true });
      return { content: `SkillManage: deleted skill "${name}".` };
    }

    // Supporting files (references/ templates/ scripts/ assets/) — path is
    // relative to the skill dir and must stay inside one of the allowed
    // subdirectories (no traversal).
    if (action === "write_file" || action === "remove_file") {
      const filePath = String(input.file_path ?? "").trim();
      if (!filePath) {
        return { content: `SkillManage: ${action} requires file_path.`, isError: true };
      }
      const parts = filePath.split(/[/\\]+/).filter(Boolean);
      if (parts.length < 2 || !ALLOWED_SUBDIRS.has(parts[0])) {
        return {
          content: `SkillManage: file_path must be under one of: ${[...ALLOWED_SUBDIRS].sort().join(", ")}. Got "${filePath}".`,
          isError: true,
        };
      }
      const skillDir = dirname(file);
      if (parts.some((part, i) => part === ".." || lstatSync(join(skillDir, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isSymbolicLink())) {
        return { content: "SkillManage: file_path must stay within the skill directory.", isError: true };
      }
      const target = join(skillDir, ...parts);
      if (isAbsolute(filePath) || normalize(relative(skillDir, target)).startsWith("..")) {
        return {
          content: "SkillManage: file_path must stay within the skill directory.",
          isError: true,
        };
      }

      if (action === "write_file") {
        if (input.file_content === undefined) {
          return { content: "SkillManage: write_file requires file_content.", isError: true };
        }
        const content = String(input.file_content);
        if (Buffer.byteLength(content, "utf8") > MAX_SUPPORT_FILE_BYTES) {
          return {
            content: `SkillManage: file exceeds ${MAX_SUPPORT_FILE_BYTES} byte limit. Split into smaller files.`,
            isError: true,
          };
        }
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
        return { content: `SkillManage: wrote ${filePath} in skill "${name}".` };
      }

      // remove_file
      if (!existsSync(target)) {
        return { content: `SkillManage: file ${filePath} not found in skill "${name}".`, isError: true };
      }
      rmSync(target, { force: true });
      return { content: `SkillManage: removed ${filePath} from skill "${name}".` };
    }

    return {
      content:
        "SkillManage: unknown action. Use create | write | patch | write_file | remove_file | delete | list.",
      isError: true,
    };
  },
};
