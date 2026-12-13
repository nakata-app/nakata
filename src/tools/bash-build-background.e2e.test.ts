import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "./bash.ts";
import { bashOutputTool } from "./bash-output.ts";
import { kill } from "./bg-process.ts";
import type { ToolContext } from "./types.ts";

test("npm build detaches, status is immediate, and background result remains readable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nakata-build-background-test-"));
  let id = "";
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({private:true,scripts:{build:"node -e 'setTimeout(() => console.log(\"BUILD_DONE\"), 450)'"}}));
    const ctx = { cwd: dir, env: {} } as ToolContext;
    const started = performance.now();
    const output = await bashTool.execute({ command: "npm run build" }, ctx);
    id = /background process (bg_[a-z0-9]+)/.exec(output.content)?.[1] ?? "";
    expect(id).toMatch(/^bg_[a-z0-9]+$/);
    expect(performance.now() - started).toBeLessThan(500);
    const immediately = await bashOutputTool.execute({ bash_id: id }, ctx);
    expect(immediately.content).toContain("Status: running");
    expect((await bashOutputTool.execute({ bash_id: `${id}.` }, ctx)).isError).not.toBe(true);
    let final = await bashOutputTool.execute({ bash_id: id }, ctx);
    const deadline = performance.now() + 10_000;
    while (!final.content.includes("Status: exited") && performance.now() < deadline) {
      await Bun.sleep(100);
      final = await bashOutputTool.execute({ bash_id: id }, ctx);
    }
    expect(final.content).toContain("Status: exited (code 0)");
    expect(final.content).toContain("BUILD_DONE");
  } finally {
    if (id) kill(id);
    rmSync(dir, { recursive:true, force:true });
  }
});
