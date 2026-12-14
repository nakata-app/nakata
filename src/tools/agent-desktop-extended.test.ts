import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DESKTOP_COMMAND_MATRIX, createComputerExtendedTools } from "./agent-desktop-extended.ts";
import { createComputerUseTools } from "./agent-desktop-computer-use.ts";
import type { ComputerCommandResult } from "./agent-desktop-computer-use.ts";
import type { Tool, ToolContext } from "./types.ts";

function context(): ToolContext {
  return { cwd: "/tmp/nakata-test-project", env: { PATH: "/usr/bin" }, readFileState: new Map(), taskSessionId: "extended-test" };
}
function envelope(data: unknown, ok = true): ComputerCommandResult {
  return {
    stdout: JSON.stringify(ok ? { ok: true, data, version: "2.5" } : { ok: false, error: data, version: "2.5" }),
    stderr: "",
    code: 0,
  };
}
function byName(name: string, tools: Tool[]): Tool {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error("missing " + name);
  return tool;
}
async function errorOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected the call to be rejected");
}

describe("Agent Desktop extended command surface", () => {
  test("parity matrix maps all 61 upstream commands without hiding reserved operations", () => {
    expect(AGENT_DESKTOP_COMMAND_MATRIX).toHaveLength(61);
    const names = AGENT_DESKTOP_COMMAND_MATRIX.map(([name]) => name);
    expect(new Set(names).size).toBe(61);
    const supported = AGENT_DESKTOP_COMMAND_MATRIX.filter(([, , state]) => state === "supported");
    const reserved = AGENT_DESKTOP_COMMAND_MATRIX.filter(([, , state]) => state === "reserved");
    expect(supported).toHaveLength(57);
    expect(reserved.map(([name]) => name)).toEqual(["key-down", "key-up", "mouse-down", "mouse-up"]);
    const toolNames = new Set([
      ...createComputerUseTools().map((tool) => tool.name),
      ...createComputerExtendedTools().map((tool) => tool.name),
    ]);
    for (const [, mapping] of supported) {
      const root = mapping.split(/[:/]/)[0]!;
      expect(toolNames.has(root)).toBe(true);
    }
  });

  test("registers all expanded commands with read/write permission metadata", () => {
    const tools = createComputerExtendedTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "ComputerListDisplays", "ComputerCloseApp", "ComputerFocusWindow", "ComputerManageWindow",
      "ComputerOpenSystemSurface", "ComputerPermissionStatus", "ComputerPermissionGuide", "ComputerPermissionRequest",
      "ComputerClipboardRead", "ComputerClipboardWrite", "ComputerClipboardClear",
      "ComputerListNotifications", "ComputerDismissNotification", "ComputerDismissAllNotifications", "ComputerNotificationAction",
      "ComputerSkills", "ComputerVersion", "ComputerHelp", "ComputerSessionStart", "ComputerSessionEnd", "ComputerSessionList", "ComputerSessionGc",
      "ComputerTraceShow", "ComputerTraceExport", "ComputerBatch", "ComputerTripleClick", "ComputerRawPointer",
      "ComputerSandboxStatus", "ComputerSandbox",
    ]);
    for (const name of ["ComputerListDisplays", "ComputerPermissionStatus", "ComputerClipboardRead", "ComputerListNotifications", "ComputerSkills", "ComputerVersion", "ComputerHelp", "ComputerSessionList", "ComputerTraceShow", "ComputerSandboxStatus"]) {
      expect(byName(name, tools).readOnly).toBe(true);
    }
    for (const name of ["ComputerCloseApp", "ComputerFocusWindow", "ComputerManageWindow", "ComputerOpenSystemSurface", "ComputerPermissionGuide", "ComputerPermissionRequest", "ComputerClipboardWrite", "ComputerClipboardClear", "ComputerDismissNotification", "ComputerDismissAllNotifications", "ComputerNotificationAction", "ComputerSessionStart", "ComputerSessionEnd", "ComputerSessionGc", "ComputerTraceExport", "ComputerBatch", "ComputerTripleClick", "ComputerRawPointer", "ComputerSandbox"]) {
      expect(byName(name, tools).readOnly).toBe(false);
    }
  });

  test("maps window controls to exact upstream commands", async () => {
    const calls: string[][] = [];
    const tools = createComputerExtendedTools({ run: async (args) => { calls.push(args); return envelope({}); } });
    for (const action of ["focus", "move", "resize", "minimize", "maximize", "restore"]) {
      const input: Record<string, unknown> = { action, app: "Finder", windowId: "w-123" };
      if (action === "move") Object.assign(input, { x: -40, y: 80 });
      if (action === "resize") Object.assign(input, { width: 900, height: 700 });
      await byName("ComputerManageWindow", tools).execute(input, context());
    }
    expect(calls[0]).toContain("focus-window");
    expect(calls[1]).toContain("move-window");
    expect(calls[1]).toContain("-40");
    expect(calls[2]).toContain("resize-window");
    expect(calls[2]).toContain("900");
    expect(calls[3]).toContain("minimize");
    expect(calls[4]).toContain("maximize");
    expect(calls[5]).toContain("restore");
  });

  test("rejects path-based application targets and invalid window sizes before dispatch", async () => {
    let calls = 0;
    const tools = createComputerExtendedTools({ run: async () => { calls++; return envelope({}); } });
    expect(await errorOf(() => byName("ComputerCloseApp", tools).execute({ app: "/Applications/Calculator.app" }, context()))).toContain("not a path");
    expect(await errorOf(() => byName("ComputerManageWindow", tools).execute({ action: "resize", app: "Finder", width: 10, height: 600 }, context()))).toContain("between 100 and 20000");
    expect(calls).toBe(0);
  });

  test("requires exactly one safe clipboard representation and preserves argv boundaries", async () => {
    const dir = mkdtempSync(join("/tmp", "nakata-extended-test-"));
    const image = join(dir, "image.png");
    const file = join(dir, "doc.txt");
    writeFileSync(image, Buffer.from([137,80,78,71,13,10,26,10]));
    writeFileSync(file, "doc");
    const calls: string[][] = [];
    try {
      const tools = createComputerExtendedTools({ run: async (args) => { calls.push(args); return envelope({ type: "text", text: "ok" }); } });
      await byName("ComputerClipboardWrite", tools).execute({ text: "text with spaces | ;" }, context());
      expect(calls[0]).toContain("clipboard-set");
      expect(calls[0]).toContain("text with spaces | ;");
      await byName("ComputerClipboardWrite", tools).execute({ imagePath: image }, context());
      expect(calls[1]).toContain("--image");
      await byName("ComputerClipboardWrite", tools).execute({ fileUrls: [file] }, context());
      expect(calls[2]).toContain("--file-url");
      expect(await errorOf(() => byName("ComputerClipboardWrite", tools).execute({ text: "x", imagePath: image }, context()))).toContain("exactly one");
      expect(calls).toHaveLength(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("clipboard image reads return validated PNG attachments and clean temporary files", async () => {
    const png = Buffer.from([137,80,78,71,13,10,26,10]);
    let outputPath = "";
    const tools = createComputerExtendedTools({ run: async (args) => {
      const outIndex = args.indexOf("--out");
      if (outIndex >= 0) {
        outputPath = args[outIndex + 1]!;
        writeFileSync(outputPath, png);
        return envelope({ type: "image", path: outputPath, mime_type: "image/png", bytes: png.length });
      }
      return envelope({ type: "text", text: "safe test" });
    } });
    const image = await byName("ComputerClipboardRead", tools).execute({ format: "image" }, context());
    expect(image.isError).toBeFalsy();
    expect(image.images).toEqual([{ mediaType: "image/png", data: png.toString("base64") }]);
    expect(image.content).toContain("imageAttached");
    expect(() => writeFileSync(outputPath, png)).toThrow();
    const text = await byName("ComputerClipboardRead", tools).execute({ format: "text" }, context());
    expect(text.content).toContain("safe test");
  });

  test("session start forwards trace/screenshot/multi-agent configuration and permissions stay separated", async () => {
    const calls: string[][] = [];
    const tools = createComputerExtendedTools({ run: async (args) => { calls.push(args); return envelope({}); } });
    await byName("ComputerSessionStart", tools).execute({
      name: "Nakata smoke", tracing: true, screenshots: true, cursor: true, multiAgent: true,
      tracePath: "/tmp/nakata-agent.trace", traceStrict: true,
    }, context());
    expect(calls[0]).toContain("--screenshots");
    expect(calls[0]).toContain("--cursor");
    expect(calls[0]).toContain("--multi-agent");
    expect(calls[0]).toContain("--trace");
    expect(calls[0]).toContain("--trace-strict");
    expect(await errorOf(() => byName("ComputerSessionStart", tools).execute({ tracing: false, screenshots: true }, context()))).toContain("require tracing");
    await byName("ComputerPermissionStatus", tools).execute({}, context());
    await byName("ComputerPermissionGuide", tools).execute({}, context());
    await byName("ComputerPermissionRequest", tools).execute({}, context());
    expect(calls[1]).toContain("permissions");
    expect(calls[2]).toContain("--guide");
    expect(calls[3]).toContain("--request");
  });

  test("notification mutations require an identity fingerprint", async () => {
    let calls = 0;
    const tools = createComputerExtendedTools({ run: async () => { calls++; return envelope({}); } });
    expect(await errorOf(() => byName("ComputerDismissNotification", tools).execute({ index: 1 }, context()))).toContain("expectedApp or expectedTitle");
    expect(await errorOf(() => byName("ComputerNotificationAction", tools).execute({ index: 1, action: "Reply" }, context()))).toContain("expectedApp or expectedTitle");
    expect(calls).toBe(0);
    const good = await byName("ComputerDismissNotification", tools).execute({ index: 2, expectedApp: "Messages" }, context());
    expect(good.isError).toBeFalsy();
    expect(calls).toBe(1);
  });

  test("batch preserves ordered commands and blocks reserved or nested operations", async () => {
    let captured: string[] = [];
    const tools = createComputerExtendedTools({ run: async (args) => { captured = args; return envelope({ results: [] }); } });
    const ok = await byName("ComputerBatch", tools).execute({
      stopOnError: true,
      timeoutMs: 20_000,
      steps: [{ command: "snapshot", args: { app: "Finder" } }, { command: "wait", args: { ms: 100 } }],
    }, context());
    expect(ok.isError).toBeFalsy();
    expect(captured).toContain("batch");
    expect(captured).toContain("--timeout-ms");
    expect(captured).toContain("20000");
    expect(captured.some((value) => value.includes('"command":"snapshot"'))).toBe(true);
    expect(await errorOf(() => byName("ComputerBatch", tools).execute({ steps: [{ command: "batch", args: {} }] }, context()))).toContain("unsupported batch command");
    expect(await errorOf(() => byName("ComputerBatch", tools).execute({ steps: [{ command: "mouse-down", args: { xy: "1,2" } }] }, context()))).toContain("unsupported batch command");
  });

  test("raw pointer verifies display bounds before any physical command", async () => {
    const calls: string[][] = [];
    const tools = createComputerExtendedTools({
      run: async (args) => {
        calls.push(args);
        if (args.includes("list-displays")) {
          return envelope([{ id: "1", bounds: { x: 0, y: 0, width: 2560, height: 1440 }, is_primary: true }]);
        }
        return envelope({ action: "mouse-move" });
      },
    });
    const good = await byName("ComputerRawPointer", tools).execute({ action: "click", x: 200, y: 300, modifiers: ["shift", "cmd"] }, context());
    expect(good.isError).toBeFalsy();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("mouse-click");
    expect(calls[1]).toContain("--modifiers");
    expect(calls[1]).toContain("shift");
    expect(calls[1]).toContain("cmd");
    expect(await errorOf(() => byName("ComputerRawPointer", tools).execute({ action: "click", x: 4000, y: 300 }, context()))).toContain("outside all connected displays");
    expect(calls).toHaveLength(3);
  });

  test("trace export refuses overwrite and session gc is ended-only", async () => {
    const dir = mkdtempSync(join("/tmp", "nakata-trace-test-"));
    const existing = join(dir, "already.html");
    writeFileSync(existing, "preserve");
    const calls: string[][] = [];
    try {
      const tools = createComputerExtendedTools({ run: async (args) => { calls.push(args); return envelope({}); } });
      expect(await errorOf(() => byName("ComputerTraceExport", tools).execute({ outputPath: existing }, context()))).toContain("refusing to overwrite");
      await byName("ComputerSessionGc", tools).execute({ olderThanSeconds: 3600 }, context());
      expect(calls[0]).toContain("gc");
      expect(calls[0]).toContain("--ended");
      expect(calls[0]).toContain("3600");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("ComputerSandboxStatus and ComputerSandbox map read-only and lifecycle commands with strict validation", async () => {
    const calls: string[][] = [];
    const tools = createComputerExtendedTools({ run: async (args) => { calls.push(args); return envelope({ state: "ready" }); } });
    await byName("ComputerSandboxStatus", tools).execute({}, context());
    expect(calls[0]).toContain("sandbox");
    expect(calls[0]).toContain("list");
    await byName("ComputerSandboxStatus", tools).execute({ action: "providers" }, context());
    expect(calls[1]).toContain("sandbox");
    expect(calls[1]).toContain("install");
    await byName("ComputerSandboxStatus", tools).execute({ action: "status", name: "work-1" }, context());
    expect(calls[2]).toContain("status");
    expect(calls[2]).toContain("work-1");
    expect(await errorOf(() => byName("ComputerSandboxStatus", tools).execute({ action: "list", name: "work-1" }, context()))).toContain("only valid when action=status");
    expect(await errorOf(() => byName("ComputerSandboxStatus", tools).execute({ action: "status", name: "UPPERCASE" }, context()))).toContain("lowercase letters, digits or hyphens");

    await byName("ComputerSandbox", tools).execute({ action: "install", provider: "macos" }, context());
    expect(calls[3]).toEqual(expect.arrayContaining(["sandbox", "install", "macos"]));
    await byName("ComputerSandbox", tools).execute({ action: "create", name: "work-1", provider: "macos", settings: { from: "base", ipsw: "latest" } }, context());
    expect(calls[4]).toEqual(expect.arrayContaining(["sandbox", "create", "work-1", "--provider", "macos", "--set", "from=base", "--set", "ipsw=latest"]));
    await byName("ComputerSandbox", tools).execute({ action: "start", name: "work-1", window: true, settings: { title: "Review build" } }, context());
    expect(calls[5]).toEqual(expect.arrayContaining(["sandbox", "start", "work-1", "--window", "--set", "title=Review build"]));
    await byName("ComputerSandbox", tools).execute({ action: "ClipboardCheck" as never }, context()).catch(() => {});
    // While work-1 is active in the session, non-hostOnly tools automatically route into work-1 without a sandbox parameter
    await byName("ComputerClipboardClear", tools).execute({}, context());
    expect(calls[6].slice(0, 4)).toEqual(["sandbox", "exec", "work-1", "--"]);
    await byName("ComputerSandbox", tools).execute({ action: "stop", name: "work-1" }, context());
    expect(calls[7]).toEqual(expect.arrayContaining(["sandbox", "stop", "work-1"]));
    // After stop, tools automatically return to host execution
    await byName("ComputerClipboardClear", tools).execute({}, context());
    expect(calls[8][0]).toBe("--session");
    await byName("ComputerSandbox", tools).execute({ action: "use", name: "work-1" }, context());
    await byName("ComputerClipboardClear", tools).execute({}, context());
    expect(calls[9].slice(0, 4)).toEqual(["sandbox", "exec", "work-1", "--"]);
    await byName("ComputerSandbox", tools).execute({ action: "host" }, context());
    await byName("ComputerClipboardClear", tools).execute({}, context());
    expect(calls[10][0]).toBe("--session");
    await byName("ComputerSandbox", tools).execute({ action: "rm", name: "work-1" }, context());
    expect(calls[11]).toEqual(expect.arrayContaining(["sandbox", "rm", "work-1"]));

    expect(await errorOf(() => byName("ComputerSandbox", tools).execute({ action: "create", name: "-bad", provider: "macos" }, context()))).toContain("starting with a letter or digit");
    expect(await errorOf(() => byName("ComputerSandbox", tools).execute({ action: "create", name: "work-1", provider: "macos", settings: { "Bad-Key": "1" } }, context()))).toContain("setting key");
    expect(await errorOf(() => byName("ComputerBatch", tools).execute({ steps: [{ command: "sandbox", args: {} }] }, context()))).toContain("unsupported batch command");
  });
});
