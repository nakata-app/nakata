import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { skillManageTool } from "./skill-manage.ts";
import { skillTool } from "./skill.ts";
import type { ToolContext } from "./types.ts";

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    env: { PATH: "/usr/bin" },
    readFileState: new Map(),
  };
}

describe("skillManageTool (model skill authoring)", () => {
  test("create writes SKILL.md and list sees it", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      const created = await skillManageTool.execute(
        {
          action: "create",
          name: "release-flow",
          description: "Verified release procedure",
          body: "1. Run bun test\n2. Run typecheck",
        },
        c,
      );
      expect(created.isError).toBeFalsy();
      const file = join(home, ".nakata", "skills", "release-flow", "SKILL.md");
      expect(existsSync(file)).toBe(true);
      const text = readFileSync(file, "utf8");
      expect(text).toContain("name: release-flow");
      expect(text).toContain("description: Verified release procedure");
      expect(text).toContain("1. Run bun test");

      const listed = await skillManageTool.execute({ action: "list" }, c);
      expect(listed.isError).toBeFalsy();
      expect(listed.content).toContain("release-flow");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("create refuses on name collision", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "dup", description: "d", body: "x" },
        c,
      );
      const again = await skillManageTool.execute(
        { action: "create", name: "dup", description: "d", body: "y" },
        c,
      );
      expect(again.isError).toBe(true);
      expect(again.content).toContain("already exists");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("patch replaces exact text and keeps description", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        {
          action: "create",
          name: "flow",
          description: "keep me",
          body: "1. build\n2. deploy",
        },
        c,
      );
      const patched = await skillManageTool.execute(
        { action: "patch", name: "flow", old_string: "1. build", new_string: "1. compile" },
        c,
      );
      expect(patched.isError).toBeFalsy();
      const file = join(home, ".nakata", "skills", "flow", "SKILL.md");
      const text = readFileSync(file, "utf8");
      expect(text).toContain("description: keep me");
      expect(text).toContain("1. compile");
      expect(text).not.toContain("1. build");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("patch is whitespace/indentation tolerant (fuzzy)", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        {
          action: "create",
          name: "fmt",
          description: "f",
          body: "line one\n    indented line two\nline three",
        },
        c,
      );
      // Search string has different indentation than the file — must still match.
      const patched = await skillManageTool.execute(
        { action: "patch", name: "fmt", old_string: "indented line two", new_string: "changed" },
        c,
      );
      expect(patched.isError).toBeFalsy();
      const file = join(home, ".nakata", "skills", "fmt", "SKILL.md");
      expect(readFileSync(file, "utf8")).toContain("changed");
      expect(readFileSync(file, "utf8")).not.toContain("indented line two");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("patch no-match returns preview and does not write", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "noop", description: "d", body: "original body" },
        c,
      );
      const result = await skillManageTool.execute(
        { action: "patch", name: "noop", old_string: "not present", new_string: "x" },
        c,
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("original body");
      const file = join(home, ".nakata", "skills", "noop", "SKILL.md");
      expect(readFileSync(file, "utf8")).toContain("original body");
      expect(readFileSync(file, "utf8")).not.toContain("x");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("write replaces whole body preserving description", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "w", description: "desc here", body: "old" },
        c,
      );
      const written = await skillManageTool.execute(
        { action: "write", name: "w", body: "brand new content" },
        c,
      );
      expect(written.isError).toBeFalsy();
      const file = join(home, ".nakata", "skills", "w", "SKILL.md");
      const text = readFileSync(file, "utf8");
      expect(text).toContain("description: desc here");
      expect(text).toContain("brand new content");
      expect(text).not.toContain("old");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("delete requires confirm=true", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "del", description: "d", body: "x" },
        c,
      );
      const refused = await skillManageTool.execute(
        { action: "delete", name: "del" },
        c,
      );
      expect(refused.isError).toBe(true);
      expect(existsSync(join(home, ".nakata", "skills", "del"))).toBe(true);

      const done = await skillManageTool.execute(
        { action: "delete", name: "del", confirm: true },
        c,
      );
      expect(done.isError).toBeFalsy();
      expect(existsSync(join(home, ".nakata", "skills", "del"))).toBe(false);
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("write_file adds a supporting file, remove_file deletes it", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "wf", description: "d", body: "x" },
        c,
      );
      const written = await skillManageTool.execute(
        { action: "write_file", name: "wf", file_path: "scripts/helper.sh", file_content: "#!/bin/sh\necho hi" },
        c,
      );
      expect(written.isError).toBeFalsy();
      const helper = join(home, ".nakata", "skills", "wf", "scripts", "helper.sh");
      expect(existsSync(helper)).toBe(true);
      expect(readFileSync(helper, "utf8")).toContain("echo hi");

      const removed = await skillManageTool.execute(
        { action: "remove_file", name: "wf", file_path: "scripts/helper.sh" },
        c,
      );
      expect(removed.isError).toBeFalsy();
      expect(existsSync(helper)).toBe(false);
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("write_file rejects paths outside allowed subdirs", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "guard", description: "d", body: "x" },
        c,
      );
      const bad = await skillManageTool.execute(
        { action: "write_file", name: "guard", file_path: "../escape.sh", file_content: "x" },
        c,
      );
      expect(bad.isError).toBe(true);
      const traversal = await skillManageTool.execute(
        { action: "write_file", name: "guard", file_path: "SKILL.md", file_content: "x" },
        c,
      );
      expect(traversal.isError).toBe(true);
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Skill tool can invoke a created skill (read path intact)", async () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-skill-manage-"));
    process.env.NAKATA_RUNTIME_HOME = home;
    delete process.env.SVELKA_RUNTIME_HOME;
    try {
      const c = ctx("/tmp");
      await skillManageTool.execute(
        { action: "create", name: "helper", description: "h", body: "do the thing" },
        c,
      );
      let loadedBody = "";
      const loadCtx: ToolContext = {
        ...ctx("/tmp"),
        loadSkill: async (name, args) => {
          loadedBody = `${name}|${args}`;
          return { content: `loaded ${name}` };
        },
      };
      const result = await skillTool.execute({ skill: "helper", args: "x" }, loadCtx);
      expect(result.isError).toBeFalsy();
      expect(loadedBody).toBe("helper|x");
    } finally {
      delete process.env.NAKATA_RUNTIME_HOME;
      delete process.env.SVELKA_RUNTIME_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
