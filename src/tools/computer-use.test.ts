import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  type ComputerCommandResult,
  createComputerUseTools,
  setSessionSandbox,
} from "./agent-desktop-computer-use.ts";
import type { Tool, ToolContext } from "./types.ts";

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: "/tmp/nakata-project",
    env: { PATH: "/usr/bin" },
    readFileState: new Map(),
    taskSessionId: "task-session-1",
    ...overrides,
  };
}

function envelope(data: unknown, ok = true): ComputerCommandResult {
  return {
    stdout: JSON.stringify(ok ? { ok: true, data, version: "2.5" } : { ok: false, error: data, version: "2.5" }),
    stderr: "",
    code: 0,
  };
}

function byName(name: string, tools = createComputerUseTools()): Tool["execute"] {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error("Missing tool " + name);
  return found.execute;
}

async function captureError(run: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected the operation to throw");
}

describe("Nakata Computer Use tools", () => {
  test("registers observation and action tools with correct permission metadata", () => {
    const tools = createComputerUseTools();
    expect(tools.map((item) => item.name)).toEqual([
      "ComputerStatus",
      "ComputerListApps",
      "ComputerListWindows",
      "ComputerListSurfaces",
      "ComputerSnapshot",
      "ComputerFind",
      "ComputerGet",
      "ComputerIs",
      "ComputerWait",
      "ComputerLaunchApp",
      "ComputerWindow",
      "ComputerAct",
      "ComputerHover",
      "ComputerDrag",
      "ComputerPointer",
      "ComputerScreenshot",
      "ComputerCursorOverlay",
    ]);
    expect(tools.find((item) => item.name === "ComputerStatus")?.readOnly).toBe(true);
    expect(tools.find((item) => item.name === "ComputerListWindows")?.concurrencySafe).toBe(true);
    expect(tools.find((item) => item.name === "ComputerSnapshot")?.readOnly).toBe(true);
    expect(tools.find((item) => item.name === "ComputerSnapshot")?.concurrencySafe).toBe(false);
    expect(tools.find((item) => item.name === "ComputerAct")?.readOnly).toBe(false);
    expect(tools.find((item) => item.name === "ComputerLaunchApp")?.readOnly).toBe(false);
    expect(tools.find((item) => item.name === "ComputerWindow")?.readOnly).toBe(false);
    expect(tools.find((item) => item.name === "ComputerAct")?.concurrencySafe).toBeUndefined();
    for (const name of ["ComputerHover", "ComputerDrag", "ComputerPointer", "ComputerCursorOverlay"]) expect(tools.find((item) => item.name === name)?.readOnly).toBe(false);
    expect(tools.find((item) => item.name === "ComputerScreenshot")?.readOnly).toBe(true);
  });

  test("status uses a stable session derived from the Nakata task context", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({
      binary: "/fake/agent-desktop",
      run: async (args) => {
        calls.push(args);
        return envelope({ platform: "macos", permissions: { accessibility: { state: "granted" } } });
      },
    });
    const executeStatus = byName("ComputerStatus", tools);
    const ctx = context();
    const first = await executeStatus({ tracePath: "/tmp/nakata.trace.jsonl", traceStrict: true }, ctx);
    const second = await executeStatus({}, ctx);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(calls).toHaveLength(2);
    expect(calls[0].slice(0, 4)).toEqual(calls[1].slice(0, 4));
    expect(calls[0][0]).toBe("--session");
    expect(calls[0][1]).toMatch(/^nakata-[a-f0-9]{16}$/);
    expect(calls[0]).toContain("status");
    expect(calls[0]).toContain("--trace");
    expect(calls[0]).toContain("/tmp/nakata.trace.jsonl");
    expect(calls[0]).toContain("--trace-strict");
    expect(calls[1]).not.toContain("--trace");
  });

  test("snapshot is scoped to one app and carries optional window and same-agent refs", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        captured = args;
        return envelope({ snapshot_id: "s8f3k2p9", elements: [] });
      },
    });
    const result = await byName("ComputerSnapshot", tools)(
      { app: "Calculator", windowId: "w-1234", maxDepth: 8, agentId: "worker_1" },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(captured).toContain("snapshot");
    expect(captured).toContain("--app");
    expect(captured).toContain("Calculator");
    expect(captured).toContain("--window-id");
    expect(captured).toContain("w-1234");
    expect(captured).toContain("--agent-id");
    expect(captured).toContain("worker_1");
    expect(captured).toContain("--interactive-only");
    expect(captured).toContain("--compact");
    expect(captured).toContain("8");
    expect(captured).not.toContain("--headed");
  });

  test("list apps passes an optional app filter as one argv value", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        captured = args;
        return envelope({ apps: [] });
      },
    });
    await byName("ComputerListApps", tools)({ app: "Google Chrome" }, context());
    expect(captured).toContain("--app");
    expect(captured[captured.indexOf("--app") + 1]).toBe("Google Chrome");
  });

  test("wait uses one explicit selector and scopes text waits to an app", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        captured = args;
        return envelope({ waited: true });
      },
    });
    const result = await byName("ComputerWait", tools)(
      { text: "Ready", app: "Calculator", timeoutMs: 2_000 },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(captured).toContain("--text");
    expect(captured).toContain("Ready");
    expect(captured).toContain("--app");
    expect(captured).toContain("Calculator");
    const invalid = await captureError(() => byName("ComputerWait", tools)({}, context()));
    expect(invalid).toContain("provide exactly one");
  });

  test("ComputerWait covers delay, element predicates, menu lifecycle and notification text filters", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({ run: async (args) => { calls.push(args); return envelope({}); } });
    await byName("ComputerWait", tools)({ ms: 250 }, context());
    expect(calls[0]).toContain("wait");
    expect(calls[0]).toContain("250");
    await byName("ComputerWait", tools)({ elementRef: "@s8f3k2p9:e4", predicate: "value", value: "ready" }, context());
    expect(calls[1]).toContain("--element");
    expect(calls[1]).toContain("--predicate");
    expect(calls[1]).toContain("value");
    expect(calls[1]).toContain("--value");
    await byName("ComputerWait", tools)({ menuClosed: true }, context());
    expect(calls[2]).toContain("--menu-closed");
    await byName("ComputerWait", tools)({ notification: true, text: "Build completed", app: "Nakata" }, context());
    expect(calls[3]).toContain("--notification");
    expect(calls[3]).toContain("--text");
    expect(calls[3]).toContain("Build completed");
    expect(await captureError(() => byName("ComputerWait", tools)({ elementRef: "@s8f3k2p9:e4", predicate: "value" }, context()))).toContain("value is required");
  });

  test("ComputerLaunchApp passes repeatable app args, environment, cwd, no-attach and CDP", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({ run: async (args) => { captured = args; return envelope({ launched: true }); } });
    await byName("ComputerLaunchApp", tools)({
      app: "com.example.Demo",
      args: ["--safe-mode", "hello world"],
      env: { DEMO_MODE: "1", LANG: "en_US.UTF-8" },
      cwd: "/tmp/demo",
      noAttach: true,
      activate: true,
      cdpPort: 9222,
    }, context());
    expect(captured).toContain("--arg=--safe-mode");
    expect(captured).toContain("--arg=hello world");
    expect(captured).toContain("--env=DEMO_MODE=1");
    expect(captured).toContain("--cwd");
    expect(captured).toContain("/tmp/demo");
    expect(captured).toContain("--no-attach");
    expect(captured).toContain("--activate");
    expect(captured).toContain("--cdp=9222");
  });

  test("launch and window management are modifying tools and use typed argv", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        calls.push(args);
        return envelope({ launched: true });
      },
    });
    const launch = tools.find((item) => item.name === "ComputerLaunchApp");
    const window = tools.find((item) => item.name === "ComputerWindow");
    expect(launch?.readOnly).toBe(false);
    expect(window?.readOnly).toBe(false);
    await byName("ComputerLaunchApp", tools)({ app: "Calculator" }, context());
    expect(calls[0]).toContain("launch");
    expect(calls[0]).toContain("Calculator");
    expect(calls[0]).not.toContain("--activate");
    await byName("ComputerLaunchApp", tools)({ app: "Calculator", activate: true }, context());
    expect(calls[1]).toContain("--activate");
    await byName("ComputerWindow", tools)({ action: "minimize", app: "Calculator", windowId: "w-123" }, context());
    expect(calls[2]).toContain("minimize");
    expect(calls[2]).toContain("--window-id");
    expect(calls[2]).toContain("w-123");
  });

  test("surface listing is app-filterable and invalid launch paths are rejected", async () => {
    let captured: string[] = [];
    let calls = 0;
    const tools = createComputerUseTools({
      run: async (args) => {
        calls++;
        captured = args;
        return envelope({ surfaces: [] });
      },
    });
    await byName("ComputerListSurfaces", tools)({ app: "Calculator" }, context());
    expect(captured).toContain("list-surfaces");
    expect(captured).toContain("--app");
    const error = await captureError(() => byName("ComputerLaunchApp", tools)({ app: "/tmp/payload.app" }, context()));
    expect(error).toContain("not a path or option");
    expect(calls).toBe(1);
  });

  test("type action preserves user text as a single argument and is mutating", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        captured = args;
        return envelope({ disposition: { delivery: "delivered", retry: "never" } });
      },
    });
    const act = tools.find((item) => item.name === "ComputerAct");
    expect(act?.readOnly).toBe(false);
    const result = await byName("ComputerAct", tools)(
      { action: "type", delivery: "semantic", ref: "@s8f3k2p9:e12", text: "hello; not a shell command" },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(captured).toContain("type");
    expect(captured).toContain("@s8f3k2p9:e12");
    expect(captured).toContain("hello; not a shell command");
    expect(captured).not.toContain("--headed");
  });

  test("invalid and stale-shaped refs are rejected before the CLI is called", async () => {
    let calls = 0;
    const tools = createComputerUseTools({
      run: async () => {
        calls++;
        return envelope({});
      },
    });
    const error = await captureError(() => byName("ComputerAct", tools)(
      { action: "click", ref: "@e12" },
      context(),
    ));
    expect(error).toContain("snapshot-qualified");
    expect(calls).toBe(0);
  });

  test("press accepts upstream key-combo syntax and leaves dangerous-shortcut policy to Agent Desktop", async () => {
    let captured: string[] = [];
    let calls = 0;
    const tools = createComputerUseTools({
      run: async (args) => {
        calls++;
        captured = args;
        return envelope({});
      },
    });
    const executeAct = byName("ComputerAct", tools);
    const result = await executeAct(
      { action: "press", app: "Calculator", key: "cmd+q" },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(calls).toBe(1);
    expect(captured).toContain("cmd+q");
    expect(captured).toContain("--app");
    expect(captured).toContain("Calculator");
    await executeAct(
      { action: "press", app: "Calculator", key: "ctrl+shift+z", force: true },
      context(),
    );
    expect(captured).toContain("ctrl+shift+z");
    expect(captured).toContain("--force");
    expect(await captureError(() => executeAct(
      { action: "press", app: "Calculator", key: "cmd+unknown" },
      context(),
    ))).toContain("Unsupported key name");
  });

  test("invalid action payloads and unsafe app/window values never reach the CLI", async () => {
    let calls = 0;
    const tools = createComputerUseTools({
      run: async () => {
        calls++;
        return envelope({});
      },
    });
    const executeAct = byName("ComputerAct", tools);
    const actionError = await captureError(() => executeAct(
      { action: "mouse-click", ref: "@s8f3k2p9:e2" }, context(),
    ));
    const windowError = await captureError(() => byName("ComputerSnapshot", tools)(
      { app: "Calculator", windowId: "../other-window" },
      context(),
    ));
    expect(actionError).toContain("Unsupported ComputerAct action");
    expect(windowError).toContain("windowId has an invalid format");
    expect(calls).toBe(0);
  });

  test("Agent Desktop error envelopes preserve disposition and are marked errors", async () => {
    const tools = createComputerUseTools({
      run: async () => envelope({
        code: "STALE_REF",
        disposition: { delivery: "not_delivered", retry: "safe" },
        message: "ref expired",
      }, false),
    });
    const result = await byName("ComputerAct", tools)(
      { action: "click", ref: "@s8f3k2p9:e3" },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("STALE_REF");
    expect(result.content).toContain('"retry": "safe"');
  });


  test("ComputerAct defaults to visible physical input with semantic mode as an explicit opt-out", async () => {
    let captured: string[] = [];
    const tools = createComputerUseTools({ run: async (args) => { captured = args; return envelope({ disposition: { delivery: "delivered", retry: "never" } }); } });
    const physical = await byName("ComputerAct", tools)({ action: "click", ref: "@s8f3k2p9:e12" }, context());
    expect(physical.isError).toBeFalsy();
    expect(captured).toContain("--headed");
    expect(captured).toContain("click");
    await byName("ComputerAct", tools)({ action: "click", delivery: "semantic", ref: "@s8f3k2p9:e12" }, context());
    expect(captured).not.toContain("--headed");
    await byName("ComputerAct", tools)({ action: "double-click", ref: "@s8f3k2p9:e12" }, context());
    expect(captured).toContain("double-click");
    expect(captured).toContain("--headed");
  });

  test("hover and drag use fresh refs and physical headed input", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({ run: async (args) => { calls.push(args); return envelope({ disposition: { delivery: "delivered", retry: "never" } }); } });
    await byName("ComputerHover", tools)({ ref: "@s8f3k2p9:e12" }, context());
    expect(calls[0]).toContain("hover");
    expect(calls[0]).toContain("--headed");
    await byName("ComputerDrag", tools)({ fromRef: "@s8f3k2p9:e12", toRef: "@s8f3k2p9:e13" }, context());
    expect(calls[1]).toContain("drag");
    expect(calls[1]).toContain("--from");
    expect(calls[1]).toContain("@s8f3k2p9:e12");
    expect(calls[1]).toContain("--to");
    expect(calls[1]).toContain("@s8f3k2p9:e13");
    expect(calls[1]).toContain("--headed");
    const error = await captureError(() => byName("ComputerDrag", tools)({ fromRef: "@s8f3k2p9:e12", toRef: "@s9different:e13" }, context()));
    expect(error).toContain("same snapshot");
    expect(calls).toHaveLength(2);
  });

  test("ComputerDrag validates coordinate endpoints against connected displays", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        calls.push(args);
        if (args.includes("list-displays")) {
          return envelope([{ id: "1", bounds: { x: 0, y: 0, width: 2560, height: 1440 } }]);
        }
        return envelope({ disposition: { delivery: "delivered_verified", retry: "unsafe" } });
      },
    });
    const result = await byName("ComputerDrag", tools)({ fromX: 100, fromY: 200, toX: 900, toY: 700 }, context());
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("list-displays");
    expect(calls[1]).toContain("drag");
    expect(calls[1]).toContain("--from-xy");
    expect(calls[1]).toContain("100,200");
    expect(calls[1]).toContain("--to-xy");
    expect(calls[1]).toContain("900,700");
    const outside = await captureError(() => byName("ComputerDrag", tools)({
      fromX: 100, fromY: 200, toX: 4000, toY: 700,
    }, context()));
    expect(outside).toContain("outside all connected displays");
    expect(calls).toHaveLength(3);
    const incomplete = await captureError(() => byName("ComputerDrag", tools)({ fromX: 10, toX: 20, toY: 30 }, context()));
    expect(incomplete).toContain("fromX and fromY");
  });

  test("raw pointer input is constrained to the verified app window", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        calls.push(args);
        if (args.includes("list-windows")) return envelope([{ id: "w-123", app_name: "Calculator", visible: true, minimized: false, bounds: { x: 100, y: 200, width: 400, height: 300 } }]);
        return envelope({ moved: true });
      },
    });
    const result = await byName("ComputerPointer", tools)({ action: "move", app: "Calculator", windowId: "w-123", x: 300, y: 400 }, context());
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("mouse-move");
    expect(calls[1]).toContain("--xy");
    expect(calls[1]).toContain("300,400");
    expect(calls[1]).toContain("--headed");
    const outside = await captureError(() => byName("ComputerPointer", tools)({ action: "click", app: "Calculator", windowId: "w-123", x: 10, y: 400 }, context()));
    expect(outside).toContain("inside the verified target window");
    expect(calls).toHaveLength(3);
  });

  test("cursor overlay creates a manifest session and subsequent tools reuse it", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({ run: async (args) => {
      calls.push(args);
      if (args.includes("start") && args.includes("session")) return envelope({ session_id: "overlay-session-123", trace: "off" });
      return envelope({ enabled: true, rendered: true });
    } });
    const result = await byName("ComputerCursorOverlay", tools)({
      action: "enable", label: "Nakata", maxWords: 4, fill: "#FFFFFF", rim: "#111318", accent: "#4299FF",
      noRipple: true, noHighlight: true, size: 1.5, travelMinMs: 100, travelMaxMs: 300,
      bow: 1.2, overshoot: 0.04, tremor: 1, dwellMs: 50, motionSeed: 7, multiAgent: true,
    }, context());
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toContain("session");
    expect(calls[0]).toContain("start");
    expect(calls[0]).toContain("--cursor");
    expect(calls[1]).toContain("cursor-overlay");
    expect(calls[1]).toContain("overlay-session-123");
    expect(calls[1]).toContain("--fill");
    expect(calls[1]).toContain("#FFFFFF");
    expect(calls[1]).toContain("--max-words");
    expect(calls[1]).toContain("4");
    expect(calls[1]).toContain("--travel-ms");
    expect(calls[1]).toContain("100,300");
    expect(calls[1]).toContain("--multi-agent");
    await byName("ComputerSnapshot", tools)({ app: "Calculator" }, context());
    expect(calls[2]).toContain("overlay-session-123");
    await byName("ComputerCursorOverlay", tools)({ action: "disable" }, context());
    expect(calls[3]).toContain("cursor-overlay");
    expect(calls[3]).toContain("overlay-session-123");
    expect(calls[4]).toContain("session");
    expect(calls[4]).toContain("end");
    await byName("ComputerSnapshot", tools)({ app: "Calculator" }, context());
    expect(calls[5]).not.toContain("overlay-session-123");
  });

  test("screenshot returns an image attachment and removes its temporary file", async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    let screenshotPath = "";
    const tools = createComputerUseTools({
      run: async (args) => {
        const index = args.indexOf("screenshot");
        if (index >= 0) {
          screenshotPath = args[index + 1]!;
          writeFileSync(screenshotPath, png);
        }
        return envelope({ captured: true });
      },
    });
    const result = await byName("ComputerScreenshot", tools)({ app: "Calculator", windowId: "w-123" }, context());
    expect(result.isError).toBeFalsy();
    expect(result.images).toEqual([{ mediaType: "image/png", data: png.toString("base64") }]);
    expect(result.content).toContain("Visual evidence");
    expect(result.content).toContain("sha256");
    expect(screenshotPath.length).toBeGreaterThan(0);
    expect(() => writeFileSync(screenshotPath, png)).toThrow();
  });

  test("cancelled tools cannot silently launch a process", async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const tools = createComputerUseTools({
      run: async () => {
        calls++;
        return envelope({});
      },
    });
    const result = await byName("ComputerStatus", tools)(
      {},
      context({ signal: controller.signal }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("cancelled");
    expect(calls).toBe(0);
  });

  test("sandbox parameter wraps guest commands with 'sandbox exec <name> --' and places session options after '--'", async () => {
    const calls: string[][] = [];
    const tools = createComputerUseTools({
      run: async (args) => {
        calls.push(args);
        return envelope({ snapshot_id: "s8f3k2p9", elements: [] });
      },
    });
    const res = await byName("ComputerSnapshot", tools)(
      { app: "Finder", sandbox: "work-1" },
      context(),
    );
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 4)).toEqual(["sandbox", "exec", "work-1", "--"]);
    expect(calls[0][4]).toBe("--session");
    expect(calls[0]).toContain("snapshot");
    expect(calls[0]).toContain("Finder");

    const invalidSandbox = await captureError(() => byName("ComputerSnapshot", tools)(
      { app: "Finder", sandbox: "../escape" },
      context(),
    ));
    expect(invalidSandbox).toContain("lowercase letters, digits or hyphens");
    expect(calls).toHaveLength(1);

    setSessionSandbox(context(), {}, "base");
    await byName("ComputerSnapshot", tools)({ app: "Finder" }, context());
    expect(calls[1].slice(0, 4)).toEqual(["sandbox", "exec", "base", "--"]);
    setSessionSandbox(context(), {}, undefined);
  });
});
