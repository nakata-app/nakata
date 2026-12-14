import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
  type ComputerToolOptions,
  addFlag,
  boundedInteger,
  commonArgs,
  defineTool,
  executeArgs,
  getSessionSandbox,
  nonEmptyString,
  nonEmptyStringAllowEmpty,
  optionalString,
  parseCommandResult,
  runRaw,
  setSessionSandbox,
  validateSandboxName,
} from "./agent-desktop-computer-use.ts";

const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_COMMAND_TIMEOUT_MS = 60_000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SANDBOX_PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SANDBOX_SETTING_KEY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

/** Exact top-level command parity with the installed Agent Desktop 1.3.1 CLI. */
export const AGENT_DESKTOP_COMMAND_MATRIX = [
  ["snapshot", "ComputerSnapshot", "supported"],
  ["find", "ComputerFind", "supported"],
  ["screenshot", "ComputerScreenshot", "supported"],
  ["get", "ComputerGet", "supported"],
  ["is", "ComputerIs", "supported"],
  ["click", "ComputerAct:click", "supported"],
  ["double-click", "ComputerAct:double-click", "supported"],
  ["triple-click", "ComputerTripleClick", "supported"],
  ["right-click", "ComputerAct:right-click", "supported"],
  ["type", "ComputerAct:type", "supported"],
  ["set-value", "ComputerAct:set-value", "supported"],
  ["clear", "ComputerAct:clear", "supported"],
  ["focus", "ComputerAct:focus", "supported"],
  ["select", "ComputerAct:select", "supported"],
  ["toggle", "ComputerAct:toggle", "supported"],
  ["check", "ComputerAct:check", "supported"],
  ["uncheck", "ComputerAct:uncheck", "supported"],
  ["expand", "ComputerAct:expand", "supported"],
  ["collapse", "ComputerAct:collapse", "supported"],
  ["scroll", "ComputerAct:scroll", "supported"],
  ["scroll-to", "ComputerAct:scroll-to", "supported"],
  ["press", "ComputerAct:press", "supported"],
  ["key-down", "reserved: upstream reports ACTION_NOT_SUPPORTED", "reserved"],
  ["key-up", "reserved: upstream reports ACTION_NOT_SUPPORTED", "reserved"],
  ["hover", "ComputerHover", "supported"],
  ["drag", "ComputerDrag", "supported"],
  ["mouse-move", "ComputerRawPointer:move", "supported"],
  ["mouse-click", "ComputerRawPointer:click", "supported"],
  ["mouse-down", "reserved: upstream reports POLICY_DENIED/ACTION_NOT_SUPPORTED", "reserved"],
  ["mouse-up", "reserved: upstream reports POLICY_DENIED/ACTION_NOT_SUPPORTED", "reserved"],
  ["mouse-wheel", "ComputerRawPointer:wheel", "supported"],
  ["launch", "ComputerLaunchApp", "supported"],
  ["close-app", "ComputerCloseApp", "supported"],
  ["list-windows", "ComputerListWindows", "supported"],
  ["list-displays", "ComputerListDisplays", "supported"],
  ["list-apps", "ComputerListApps", "supported"],
  ["focus-window", "ComputerFocusWindow", "supported"],
  ["resize-window", "ComputerManageWindow:resize", "supported"],
  ["move-window", "ComputerManageWindow:move", "supported"],
  ["minimize", "ComputerManageWindow:minimize", "supported"],
  ["maximize", "ComputerManageWindow:maximize", "supported"],
  ["restore", "ComputerManageWindow:restore", "supported"],
  ["list-surfaces", "ComputerListSurfaces", "supported"],
  ["open-system-surface", "ComputerOpenSystemSurface", "supported"],
  ["list-notifications", "ComputerListNotifications", "supported"],
  ["dismiss-notification", "ComputerDismissNotification", "supported"],
  ["dismiss-all-notifications", "ComputerDismissAllNotifications", "supported"],
  ["notification-action", "ComputerNotificationAction", "supported"],
  ["clipboard-get", "ComputerClipboardRead", "supported"],
  ["clipboard-set", "ComputerClipboardWrite", "supported"],
  ["clipboard-clear", "ComputerClipboardClear", "supported"],
  ["wait", "ComputerWait", "supported"],
  ["status", "ComputerStatus", "supported"],
  ["permissions", "ComputerPermissionStatus/Guide/Request", "supported"],
  ["version", "ComputerVersion", "supported"],
  ["batch", "ComputerBatch", "supported"],
  ["skills", "ComputerSkills", "supported"],
  ["session", "ComputerSessionStart/End/List/Gc", "supported"],
  ["cursor-overlay", "ComputerCursorOverlay", "supported"],
  ["trace", "ComputerTraceShow/Export + per-command trace flags", "supported"],
  ["sandbox", "ComputerSandboxStatus/ComputerSandbox", "supported"],
] as const;

function validateSandboxProvider(value: unknown): string {
  const provider = nonEmptyString(value, "provider", 32);
  if (!SANDBOX_PROVIDER_PATTERN.test(provider)) {
    throw new Error("provider must be 1-32 lowercase letters, digits, hyphens or underscores, starting with a letter");
  }
  return provider;
}

function validateSandboxSettings(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("settings must be an object of key/value strings");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) throw new Error("settings supports at most 32 entries");
  const flags: string[] = [];
  for (const [key, rawVal] of entries) {
    if (!SANDBOX_SETTING_KEY_PATTERN.test(key)) {
      throw new Error("setting key '" + key + "' must be 1-32 lowercase letters, digits or underscores, starting with a letter");
    }
    if (typeof rawVal !== "string") {
      throw new Error("setting '" + key + "' must have a string value");
    }
    if (Buffer.byteLength(rawVal, "utf8") > 1024) {
      throw new Error("setting '" + key + "' exceeds 1024 bytes");
    }
    if (/[\0\r\n]/.test(rawVal)) {
      throw new Error("setting '" + key + "' cannot contain NUL or newline characters");
    }
    flags.push("--set", key + "=" + rawVal);
  }
  return flags;
}

function make(
  options: ComputerToolOptions,
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  readOnly: boolean,
  run: (input: Record<string, unknown>, ctx: ToolContext, opts: ComputerToolOptions) => Promise<ToolResultData>,
): Tool {
  return defineTool(name, description, properties, required, readOnly, run, options);
}

function appName(input: Record<string, unknown>): string {
  const app = nonEmptyString(input.app, "app", 256);
  if (app.startsWith("-") || app.includes("/") || app.includes("\\")) {
    throw new Error("app must be a display name or bundle id, not a path or option");
  }
  return app;
}

function windowId(input: Record<string, unknown>): string | undefined {
  const value = optionalString(input.windowId, "windowId", 80);
  if (value && !/^w-[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error("windowId must be an exact w-... id");
  return value;
}

function oneOf(value: unknown, field: string, allowed: readonly string[]): string {
  const result = nonEmptyString(value, field, 64);
  if (!allowed.includes(result)) throw new Error(field + " must be one of: " + allowed.join(", "));
  return result;
}

function imageResult(result: Awaited<ReturnType<typeof runRaw>>, imagePath: string): ToolResultData {
  if (result.code !== 0) return parseCommandResult(result);
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return parseCommandResult(result); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parseCommandResult(result);
  const envelope = parsed as Record<string, unknown>;
  if (envelope.ok !== true || !envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
    return parseCommandResult(result);
  }
  const data = envelope.data as Record<string, unknown>;
  if (data.type !== "image" || !existsSync(imagePath)) return parseCommandResult(result);
  const bytes = readFileSync(imagePath);
  if (bytes.length < PNG_SIGNATURE.length || bytes.length > MAX_SCREENSHOT_BYTES || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { content: "Clipboard image is not a valid PNG or exceeds the 5 MB safety limit.", isError: true };
  }
  const { path: _path, ...metadata } = data;
  return {
    content: JSON.stringify({ ...metadata, imageAttached: true }),
    images: [{ mediaType: "image/png", data: bytes.toString("base64") }],
  };
}

export function createComputerExtendedTools(options: ComputerToolOptions = {}): Tool[] {
  const tools: Tool[] = [];

  tools.push(make(options, "ComputerListDisplays",
    "List all connected displays, absolute bounds, primary display and scale. Read-only; use before raw screen-coordinate input.",
    {}, [], true,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "list-displays"], ctx, opts)));

  tools.push(make(options, "ComputerCloseApp",
    "Gracefully quit an application and verify it exited. force=true terminates it and can lose unsaved work.",
    {
      app: { type: "string", maxLength: 256, description: "Application display name." },
      force: { type: "boolean", description: "Force-terminate instead of gracefully quitting; unsaved work can be lost." },
    }, ["app"], false,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "close-app", appName(input)];
      if (input.force === true) args.push("--force");
      return executeArgs(args, ctx, opts, 30_000);
    }));

  tools.push(make(options, "ComputerFocusWindow",
    "Bring one exact app window to the foreground and verify OS focus. Requires an app, exact window id or title.",
    {
      app: { type: "string", maxLength: 256, description: "Application display name or bundle id." },
      windowId: { type: "string", description: "Exact window id from ComputerListWindows." },
      title: { type: "string", maxLength: 512, description: "Partial window title if no windowId is supplied." },
    }, [], false,
    (input, ctx, opts) => {
      const app = optionalString(input.app, "app", 256);
      const id = windowId(input);
      const title = optionalString(input.title, "title", 512);
      if (!app && !id && !title) throw new Error("provide app, windowId or title");
      const args = [...commonArgs(ctx, input), "focus-window"];
      addFlag(args, "--app", app);
      addFlag(args, "--window-id", id);
      addFlag(args, "--title", title);
      args.push("--headed");
      return executeArgs(args, ctx, opts);
    }));

  tools.push(make(options, "ComputerManageWindow",
    "Move, resize, minimize, maximize or restore an OS window; use ComputerFocusWindow to bring it forward. Mutations require normal Nakata approval.",
    {
      action: { type: "string", enum: ["focus", "move", "resize", "minimize", "maximize", "restore"], description: "Window management operation." },
      app: { type: "string", maxLength: 256, description: "Application display name or bundle id." },
      windowId: { type: "string", description: "Exact window id from ComputerListWindows." },
      x: { type: "number", description: "New X position for move." },
      y: { type: "number", description: "New Y position for move." },
      width: { type: "number", description: "New width for resize." },
      height: { type: "number", description: "New height for resize." },
    }, ["action"], false,
    (input, ctx, opts) => {
      const action = oneOf(input.action, "action", ["focus", "move", "resize", "minimize", "maximize", "restore"]);
      const app = optionalString(input.app, "app", 256);
      const id = windowId(input);
      if (!app && !id) throw new Error("app or windowId is required");
      const args = [...commonArgs(ctx, input)];
      if (action === "focus") {
        args.push("focus-window");
      } else if (action === "move" || action === "resize") {
        args.push(action + "-window");
      } else {
        args.push(action);
      }
      addFlag(args, "--app", app);
      addFlag(args, "--window-id", id);
      if (action === "focus") {
        // Window focus is a physical foreground transition.
        args.push("--headed");
      } else if (action === "move") {
        args.push("--x", String(boundedInteger(input.x, "x", 0, -100_000, 100_000)));
        args.push("--y", String(boundedInteger(input.y, "y", 0, -100_000, 100_000)));
      } else if (action === "resize") {
        args.push("--width", String(boundedInteger(input.width, "width", 0, 100, 20_000)));
        args.push("--height", String(boundedInteger(input.height, "height", 0, 100, 20_000)));
      }
      return executeArgs(args, ctx, opts);
    }));

  tools.push(make(options, "ComputerOpenSystemSurface",
    "Open a supported OS surface such as Notification Center, Dock, Spotlight or menu-bar extras. Brings system UI forward.",
    {
      surface: { type: "string", enum: ["desktop", "dock", "spotlight", "menu-bar-extras", "notification-center", "toolbar", "window", "focused", "menu", "menubar", "sheet", "popover", "alert", "taskbar", "system-tray", "quick-settings", "system-tray-overflow", "start-menu", "action-center"], description: "OS surface; unsupported surfaces return PLATFORM_NOT_SUPPORTED." },
    }, ["surface"], false,
    (input, ctx, opts) => {
      const surface = oneOf(input.surface, "surface", ["desktop", "dock", "spotlight", "menu-bar-extras", "notification-center", "toolbar", "window", "focused", "menu", "menubar", "sheet", "popover", "alert", "taskbar", "system-tray", "quick-settings", "system-tray-overflow", "start-menu", "action-center"]);
      return executeArgs([...commonArgs(ctx, input), "open-system-surface", "--surface", surface, "--headed"], ctx, opts);
    }));

  tools.push(make(options, "ComputerPermissionStatus",
    "Read Accessibility, Screen Recording and Automation permission states without prompting.",
    {}, [], true,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "permissions"], ctx, opts)));

  tools.push(make(options, "ComputerPermissionGuide",
    "Open the macOS Privacy & Security guide for missing Accessibility or Screen Recording permission. The user still has to grant access.",
    {}, [], false,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "permissions", "--guide"], ctx, opts, 15_000)));

  tools.push(make(options, "ComputerPermissionRequest",
    "Request native OS privacy prompts for required Accessibility, Screen Recording or Automation access. The user chooses whether to grant them.",
    {}, [], false,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "permissions", "--request"], ctx, opts, 30_000)));

  tools.push(make(options, "ComputerClipboardRead",
    "Read clipboard text, auto-detected file/image/text data, PNG image or file URLs. Clipboard contents can be sensitive.",
    { format: { type: "string", enum: ["text", "auto", "image", "file-urls"], description: "Representation to read (default text)." } },
    [], true,
    async (input, ctx, opts) => {
      const format = input.format === undefined ? "text" : oneOf(input.format, "format", ["text", "auto", "image", "file-urls"]);
      if (opts.sandbox && (format === "image" || format === "auto")) {
        throw new Error("Clipboard image reads use a host-local temporary file and cannot run through sandbox exec; use format='text' or 'file-urls'.");
      }
      const dir = mkdtempSync(join(tmpdir(), "nakata-clipboard-"));
      const path = join(dir, "clipboard.png");
      try {
        const args = [...commonArgs(ctx, input), "clipboard-get", "--format", format];
        if (format === "image" || format === "auto") args.push("--out", path);
        const result = await runRaw(args, ctx, opts, 20_000);
        if (result.code !== 0) return parseCommandResult(result);
        return imageResult(result, path);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }));

  tools.push(make(options, "ComputerClipboardWrite",
    "Replace the system clipboard with exactly one representation: text, a PNG image file, or local file URLs.",
    {
      text: { type: "string", maxLength: 8000, description: "Text to write to clipboard." },
      imagePath: { type: "string", maxLength: 4096, description: "Existing PNG file to write as an image." },
      fileUrls: { type: "array", items: { type: "string", maxLength: 4096 }, minItems: 1, maxItems: 16, description: "Existing local file paths to expose as file references." },
    }, [], false,
    (input, ctx, opts) => {
      const choices = [typeof input.text === "string", Boolean(input.imagePath), input.fileUrls !== undefined];
      if (choices.filter(Boolean).length !== 1) throw new Error("provide exactly one of text, imagePath or fileUrls");
      if (opts.sandbox && (input.imagePath || input.fileUrls !== undefined)) {
        throw new Error("Clipboard imagePath and fileUrls reference host files and cannot run through sandbox exec; use text instead.");
      }
      const args = [...commonArgs(ctx, input), "clipboard-set"];
      if (typeof input.text === "string") {
        args.push(nonEmptyStringAllowEmpty(input.text, "text", 8000));
      } else if (input.imagePath) {
        const path = nonEmptyString(input.imagePath, "imagePath", 4096);
        if (!existsSync(path)) throw new Error("imagePath does not exist");
        args.push("--image", path);
      } else {
        if (!Array.isArray(input.fileUrls) || input.fileUrls.length < 1 || input.fileUrls.length > 16) throw new Error("fileUrls must contain 1-16 paths");
        for (const item of input.fileUrls) {
          const path = nonEmptyString(item, "fileUrl", 4096);
          if (!existsSync(path)) throw new Error("fileUrl does not exist: " + path);
          args.push("--file-url", path);
        }
      }
      return executeArgs(args, ctx, opts);
    }));

  tools.push(make(options, "ComputerClipboardClear",
    "Clear the system clipboard, destroying its current contents.",
    {}, [], false,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "clipboard-clear"], ctx, opts)));

  tools.push(make(options, "ComputerListNotifications",
    "Read Notification Center entries (app, title, body, action names). Notification contents may contain private information. Open Notification Center first if the native surface is closed.",
    {
      app: { type: "string", maxLength: 256, description: "Optional app filter." },
      text: { type: "string", maxLength: 512, description: "Optional body/title text filter." },
      limit: { type: "number", description: "Maximum number of entries, 1-100 (default 20)." },
    }, [], true,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "list-notifications"];
      addFlag(args, "--app", optionalString(input.app, "app", 256));
      addFlag(args, "--text", optionalString(input.text, "text", 512));
      args.push("--limit", String(boundedInteger(input.limit, "limit", 20, 1, 100)));
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerDismissNotification",
    "Dismiss one notification using its current index and a required identity fingerprint, preventing actions on a reordered stack.",
    {
      index: { type: "number", description: "1-based index from the latest ComputerListNotifications result." },
      expectedApp: { type: "string", maxLength: 256, description: "Expected app name from that list." },
      expectedTitle: { type: "string", maxLength: 512, description: "Expected title from that list." },
    }, ["index"], false,
    (input, ctx, opts) => {
      const expectedApp = optionalString(input.expectedApp, "expectedApp", 256);
      const expectedTitle = optionalString(input.expectedTitle, "expectedTitle", 512);
      if (!expectedApp && !expectedTitle) throw new Error("expectedApp or expectedTitle is required");
      const args = [...commonArgs(ctx, input), "dismiss-notification", String(boundedInteger(input.index, "index", 0, 1, 1000))];
      addFlag(args, "--expected-app", expectedApp);
      addFlag(args, "--expected-title", expectedTitle);
      args.push("--headed");
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerDismissAllNotifications",
    "Dismiss all notifications, or all notifications from one app. This cannot be undone.",
    { app: { type: "string", maxLength: 256, description: "Optional app filter." } }, [], false,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "dismiss-all-notifications"];
      addFlag(args, "--app", optionalString(input.app, "app", 256));
      args.push("--headed");
      return executeArgs(args, ctx, opts, 30_000);
    }));

  tools.push(make(options, "ComputerNotificationAction",
    "Invoke a named action button on one notification, guarded by expectedApp or expectedTitle from the latest list.",
    {
      index: { type: "number", description: "1-based notification index." },
      action: { type: "string", maxLength: 128, description: "Exact action button label." },
      expectedApp: { type: "string", maxLength: 256, description: "Expected app name." },
      expectedTitle: { type: "string", maxLength: 512, description: "Expected notification title." },
    }, ["index", "action"], false,
    (input, ctx, opts) => {
      const expectedApp = optionalString(input.expectedApp, "expectedApp", 256);
      const expectedTitle = optionalString(input.expectedTitle, "expectedTitle", 512);
      if (!expectedApp && !expectedTitle) throw new Error("expectedApp or expectedTitle is required");
      const args = [...commonArgs(ctx, input), "notification-action", String(boundedInteger(input.index, "index", 0, 1, 1000)), nonEmptyString(input.action, "action", 128)];
      addFlag(args, "--expected-app", expectedApp);
      addFlag(args, "--expected-title", expectedTitle);
      args.push("--headed");
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerSkills",
    "List or read the version-matched skills bundled inside the installed Agent Desktop binary.",
    {
      action: { type: "string", enum: ["list", "get", "path"], description: "Skill operation." },
      name: { type: "string", maxLength: 64, description: "Skill name for get, e.g. desktop or platform." },
      reference: { type: "string", maxLength: 128, description: "Optional reference name, e.g. commands-system or workflows." },
      full: { type: "boolean", description: "Append all references to a skill." },
    }, ["action"], true,
    (input, ctx, opts) => {
      const action = oneOf(input.action, "action", ["list", "get", "path"]);
      const args = [...commonArgs(ctx, input), "skills"];
      if (action === "path") args.push("path");
      if (action === "get") {
        args.push("get", nonEmptyString(input.name, "name", 64));
        const reference = optionalString(input.reference, "reference", 128);
        if (reference) args.push(reference);
        if (input.full === true) args.push("--full");
      }
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerVersion",
    "Read the installed Agent Desktop version, OS and architecture.",
    {}, [], true,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "version"], ctx, opts)));

  tools.push(make(options, "ComputerHelp",
    "Read Agent Desktop command help from the exact installed binary.",
    { command: { type: "string", maxLength: 64, description: "Optional upstream command name." } }, [], true,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "help"];
      const command = optionalString(input.command, "command", 64);
      if (command) args.push(command);
      return executeArgs(args, ctx, opts, 15_000);
    }));

  tools.push(make(options, "ComputerSessionStart",
    "Create a trace-enabled Agent Desktop session, optionally with screenshot capture, cursor overlay or per-agent cursors. Screenshot capture is unredacted and sensitive.",
    {
      name: { type: "string", maxLength: 128, description: "Optional label." },
      tracing: { type: "boolean", description: "Enable automatic trace recording (default true)." },
      screenshots: { type: "boolean", description: "Capture screenshots/refmaps before and after actions; sensitive." },
      cursor: { type: "boolean", description: "Enable cursor overlay." },
      multiAgent: { type: "boolean", description: "Create per-agent cursor configuration." },
      tracePath: { type: "string", maxLength: 4096, description: "Optional JSONL trace output path." },
      traceStrict: { type: "boolean", description: "Fail if trace setup or writes fail." },
    }, [], false,
    (input, ctx, opts) => {
      if (input.screenshots === true && input.tracing === false) throw new Error("screenshots require tracing");
      const args = ["session", "start"];
      addFlag(args, "--name", optionalString(input.name, "name", 128));
      if (input.tracing === false) args.push("--no-trace");
      if (input.screenshots === true) args.push("--screenshots");
      if (input.cursor === true) args.push("--cursor");
      if (input.multiAgent === true) args.push("--multi-agent");
      addFlag(args, "--trace", optionalString(input.tracePath, "tracePath", 4096));
      if (input.traceStrict === true) args.push("--trace-strict");
      return executeArgs(args, ctx, opts, 15_000);
    }));

  tools.push(make(options, "ComputerSessionEnd",
    "Seal a session manifest while preserving its trace data.",
    { id: { type: "string", maxLength: 80, description: "Session id; omitted uses global/session environment scope." } }, [], false,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "session", "end"];
      const id = optionalString(input.id, "id", 80);
      if (id) args.push(id);
      return executeArgs(args, ctx, opts, 15_000);
    }));

  tools.push(make(options, "ComputerSessionList",
    "List Agent Desktop session manifests and their trace metadata.",
    {}, [], true,
    (input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "session", "list"], ctx, opts)));

  tools.push(make(options, "ComputerSessionGc",
    "Remove only ended/stale Agent Desktop sessions, optionally only sessions older than the given age.",
    { olderThanSeconds: { type: "number", description: "Minimum age in seconds." } }, [], false,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "session", "gc", "--ended"];
      if (input.olderThanSeconds !== undefined) args.push("--older-than", String(boundedInteger(input.olderThanSeconds, "olderThanSeconds", 0, 0, 31_536_000)));
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerTraceShow",
    "Read a merged reliability timeline for the current Agent Desktop session. The upstream trace redacts sensitive fields.",
    {
      limit: { type: "number", description: "Last N events, 0-10000; default 500." },
      event: { type: "string", maxLength: 128, description: "Optional event-name prefix." },
    }, [], true,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "trace", "show", "--limit", String(boundedInteger(input.limit, "limit", 500, 0, 10_000))];
      addFlag(args, "--event", optionalString(input.event, "event", 128));
      return executeArgs(args, ctx, opts, 20_000);
    }));

  tools.push(make(options, "ComputerTraceExport",
    "Export a self-contained HTML viewer for the current session trace. Existing files are never overwritten.",
    {
      outputPath: { type: "string", maxLength: 4096, description: "Optional new HTML destination; omit for the default session path." },
      limit: { type: "number", description: "Maximum events to include, 0-100000 (default 5000)." },
    }, [], false,
    (input, ctx, opts) => {
      const args = [...commonArgs(ctx, input), "trace", "export"];
      const path = optionalString(input.outputPath, "outputPath", 4096);
      if (path) {
        if (opts.sandbox) throw new Error("Trace export outputPath is checked on the host and cannot run through sandbox exec; omit outputPath to use the guest session path.");
        if (existsSync(path)) throw new Error("outputPath already exists; refusing to overwrite");
        args.push("--out", path);
      }
      args.push("--limit", String(boundedInteger(input.limit, "limit", 5000, 0, 100_000)));
      return executeArgs(args, ctx, opts, 20_000);
    }));

  const batchCommands = [
    "snapshot", "find", "screenshot", "get", "is", "click", "double-click", "triple-click", "right-click",
    "type", "set-value", "clear", "focus", "select", "toggle", "check", "uncheck", "expand", "collapse",
    "scroll", "scroll-to", "press", "hover", "drag", "mouse-move", "mouse-click", "mouse-wheel",
    "launch", "close-app", "list-windows", "list-displays", "list-apps", "focus-window", "resize-window",
    "move-window", "minimize", "maximize", "restore", "list-surfaces", "open-system-surface",
    "list-notifications", "dismiss-notification", "dismiss-all-notifications", "notification-action",
    "clipboard-get", "clipboard-set", "clipboard-clear", "wait", "status", "permissions", "version",
    "skills", "session", "cursor-overlay", "trace",
  ] as const;

  tools.push(make(options, "ComputerBatch",
    "Execute up to 25 native Agent Desktop commands sequentially in one process. Not atomic; each step runs through native argument and policy validation. Nested batch is excluded.",
    {
      steps: {
        type: "array", minItems: 1, maxItems: 25,
        items: {
          type: "object",
          properties: {
            command: { type: "string", enum: batchCommands },
            args: { type: "object", additionalProperties: true, description: "Native CLI arguments for this command." },
            session: { type: "string", maxLength: 80, description: "Optional session override for this step." },
          },
          required: ["command", "args"],
          additionalProperties: false,
        },
      },
      stopOnError: { type: "boolean", description: "Stop after the first failed step." },
      headed: { type: "boolean", description: "Enable physical delivery for steps which support it." },
      timeoutMs: { type: "number", description: "Absolute batch wall-clock budget, 1,000-60,000ms (default 60,000)." },
    }, ["steps"], false,
    (input, ctx, opts) => {
      if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 25) throw new Error("steps must contain 1-25 commands");
      const allowed = new Set<string>(batchCommands);
      const steps = input.steps.map((step, index) => {
        if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error("steps[" + index + "] must be an object");
        const rec = step as Record<string, unknown>;
        const command = nonEmptyString(rec.command, "command", 64);
        if (!allowed.has(command)) throw new Error("unsupported batch command " + command);
        if (!rec.args || typeof rec.args !== "object" || Array.isArray(rec.args)) throw new Error("steps[" + index + "].args must be an object");
        const entry: Record<string, unknown> = { command, args: rec.args };
        if (rec.session !== undefined) entry.session = nonEmptyString(rec.session, "session", 80);
        return entry;
      });
      const args = [...commonArgs(ctx, input), "batch", JSON.stringify(steps)];
      if (input.stopOnError === true) args.push("--stop-on-error");
      if (input.headed === true) args.push("--headed");
      const timeout = boundedInteger(input.timeoutMs, "timeoutMs", MAX_COMMAND_TIMEOUT_MS, 1_000, MAX_COMMAND_TIMEOUT_MS);
      args.push("--timeout-ms", String(timeout));
      return executeArgs(args, ctx, opts, timeout);
    }));

  tools.push(make(options, "ComputerTripleClick",
    "Triple-click a fresh accessibility ref using physical mouse input.",
    { ref: { type: "string", description: "Fresh snapshot-qualified ref." }, timeoutMs: { type: "number", description: "Actionability wait, 1000-30000ms." } },
    ["ref"], false,
    (input, ctx, opts) => {
      const ref = nonEmptyString(input.ref, "ref", 96);
      if (!/^@[A-Za-z0-9_-]{1,64}:e\\d{1,8}$/.test(ref)) throw new Error("ref must be snapshot-qualified");
      const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 5000, 1000, 30_000);
      return executeArgs([...commonArgs(ctx, input), "triple-click", ref, "--headed", "--timeout-ms", String(timeout)], ctx, opts, timeout + 5000);
    }));

  tools.push(make(options, "ComputerRawPointer",
    "Move/click/scroll the physical OS cursor at absolute display coordinates. Coordinates are checked against current display bounds; this never focuses an app.",
    {
      action: { type: "string", enum: ["move", "click", "wheel"], description: "Physical pointer operation." },
      x: { type: "number", description: "Absolute screen X." },
      y: { type: "number", description: "Absolute screen Y." },
      button: { type: "string", enum: ["left", "right", "middle"], description: "Click button (default left)." },
      count: { type: "number", description: "Click count 1-3." },
      dx: { type: "number", description: "Horizontal wheel lines, -20..20." },
      dy: { type: "number", description: "Vertical wheel lines, -20..20." },
      modifiers: { type: "array", items: { type: "string", enum: ["shift", "meta", "ctrl", "alt", "cmd"] }, maxItems: 4, description: "Optional modifiers for click/wheel." },
    }, ["action", "x", "y"], false,
    async (input, ctx, opts) => {
      const action = oneOf(input.action, "action", ["move", "click", "wheel"]);
      const x = boundedInteger(input.x, "x", 0, -100_000, 100_000);
      const y = boundedInteger(input.y, "y", 0, -100_000, 100_000);
      const displayRead = await runRaw([...commonArgs(ctx, input), "list-displays"], ctx, opts, 10_000);
      if (displayRead.code !== 0) return parseCommandResult(displayRead);
      let envelope: Record<string, unknown>;
      try { envelope = JSON.parse(displayRead.stdout) as Record<string, unknown>; } catch { throw new Error("Invalid display response; refusing raw pointer input"); }
      if (envelope.ok !== true || !Array.isArray(envelope.data)) throw new Error("Display geometry not available; refusing raw pointer input");
      const valid = (envelope.data as Array<Record<string, unknown>>).some((display) => {
        const b = display.bounds as Record<string, unknown> | undefined;
        if (!b) return false;
        const vals = [b.x, b.y, b.width, b.height];
        if (!vals.every((v) => typeof v === "number" && Number.isFinite(v))) return false;
        const [bx, by, width, height] = vals as number[];
        return width > 0 && height > 0 && x >= bx && y >= by && x < bx + width && y < by + height;
      });
      if (!valid) throw new Error("Coordinates are outside all connected displays");
      const args = [...commonArgs(ctx, input)];
      if (action === "move") args.push("mouse-move", "--xy", x + "," + y, "--headed");
      else if (action === "click") {
        const button = input.button === undefined ? "left" : oneOf(input.button, "button", ["left", "right", "middle"]);
        args.push("mouse-click", "--xy", x + "," + y, "--button", button, "--count", String(boundedInteger(input.count, "count", 1, 1, 3)), "--headed");
      } else {
        args.push("mouse-wheel", "--x", String(x), "--y", String(y), "--dx", String(boundedInteger(input.dx, "dx", 0, -20, 20)), "--dy", String(boundedInteger(input.dy, "dy", -3, -20, 20)), "--headed");
      }
      if (input.modifiers !== undefined) {
        if (!Array.isArray(input.modifiers) || input.modifiers.length > 4) throw new Error("modifiers must contain at most four values");
        for (const item of input.modifiers) {
          const modifier = nonEmptyString(item, "modifier", 8);
          if (!["shift", "meta", "ctrl", "alt", "cmd"].includes(modifier)) throw new Error("unsupported mouse modifier");
          args.push("--modifiers", modifier);
        }
      }
      return executeArgs(args, ctx, opts, 15_000);
    }));

  tools.push(make({ ...options, hostOnly: true }, "ComputerSandboxStatus",
    "Inspect Agent Desktop sandbox providers, list local sandboxes, or check one sandbox's state and next action. Read-only.",
    {
      action: { type: "string", enum: ["providers", "list", "status"], description: "Sandbox inspection action (default list)." },
      name: { type: "string", maxLength: 32, description: "Sandbox name (1-32 lowercase letters, digits or hyphens), required when action=status." },
    }, [], true,
    (input, ctx, opts) => {
      const action = input.action === undefined ? "list" : oneOf(input.action, "action", ["providers", "list", "status"]);
      if (action === "status") {
        const name = validateSandboxName(input.name, "name");
        return executeArgs([...commonArgs(ctx, input), "sandbox", "status", name], ctx, opts, 30_000);
      }
      if (input.name !== undefined && input.name !== "") {
        throw new Error("name is only valid when action=status");
      }
      if (action === "providers") {
        return executeArgs([...commonArgs(ctx, input), "sandbox", "install"], ctx, opts, 15_000);
      }
      return executeArgs([...commonArgs(ctx, input), "sandbox", "list"], ctx, opts, 15_000);
    }));

  tools.push(make({ ...options, hostOnly: true }, "ComputerSandbox",
    "Install an Agent Desktop sandbox provider, create/start/stop/remove a local desktop sandbox VM, or bind/unbind the current session's active sandbox ('use' / 'host'). Starting or selecting ('use') a sandbox automatically routes all subsequent Computer* observation and action tools in this session into that sandbox without needing a per-tool sandbox parameter.",
    {
      action: { type: "string", enum: ["install", "create", "start", "stop", "rm", "use", "host"], description: "Sandbox lifecycle or session-binding operation." },
      name: { type: "string", maxLength: 32, description: "Sandbox name (1-32 lowercase letters, digits or hyphens); required for create, start, stop, rm and use." },
      provider: { type: "string", maxLength: 32, description: "Sandbox provider (e.g. macos); required for install and create." },
      window: { type: "boolean", description: "For start: show the sandbox's desktop in a host window instead of running headless." },
      settings: { type: "object", additionalProperties: { type: "string" }, description: "Optional provider settings (--set key=value) for create (e.g. ipsw='latest' or from='base') or start (e.g. title='Review')." },
    }, ["action"], false,
    async (input, ctx, opts) => {
      const action = oneOf(input.action, "action", ["install", "create", "start", "stop", "rm", "use", "host"]);
      if (action === "host") {
        if (input.name !== undefined && input.name !== "") throw new Error("name is not used with action=host");
        if (input.provider !== undefined && input.provider !== "") throw new Error("provider is only valid when action=install or action=create");
        if (input.window !== undefined) throw new Error("window is only valid when action=start");
        if (input.settings !== undefined) throw new Error("settings are only valid when action=create or action=start");
        setSessionSandbox(ctx, input, undefined);
        return { content: JSON.stringify({ activeSandbox: null, target: "host" }, null, 2), isError: false };
      }
      if (action === "use") {
        if (input.provider !== undefined && input.provider !== "") throw new Error("provider is only valid when action=install or action=create");
        if (input.window !== undefined) throw new Error("window is only valid when action=start");
        if (input.settings !== undefined) throw new Error("settings are only valid when action=create or action=start");
        const name = validateSandboxName(input.name, "name");
        setSessionSandbox(ctx, input, name);
        return { content: JSON.stringify({ activeSandbox: name, target: "sandbox" }, null, 2), isError: false };
      }
      const args = [...commonArgs(ctx, input), "sandbox", action];
      if (action === "install") {
        if (input.name !== undefined && input.name !== "") throw new Error("name is not used with action=install");
        if (input.window !== undefined) throw new Error("window is only valid when action=start");
        if (input.settings !== undefined) throw new Error("settings are only valid when action=create or action=start");
        args.push(validateSandboxProvider(input.provider));
        return executeArgs(args, ctx, opts, 60_000);
      }
      const name = validateSandboxName(input.name, "name");
      if (action === "create") {
        if (input.window !== undefined) throw new Error("window is only valid when action=start");
        const provider = validateSandboxProvider(input.provider);
        args.push(name, "--provider", provider, ...validateSandboxSettings(input.settings));
        return executeArgs(args, ctx, opts, 60_000);
      }
      if (input.provider !== undefined && input.provider !== "") {
        throw new Error("provider is only valid when action=install or action=create");
      }
      if (action === "start") {
        args.push(name);
        if (input.window === true) args.push("--window");
        args.push(...validateSandboxSettings(input.settings));
        const res = await executeArgs(args, ctx, opts, 60_000);
        if (!res.isError) setSessionSandbox(ctx, input, name);
        return res;
      }
      if (input.window !== undefined) throw new Error("window is only valid when action=start");
      if (input.settings !== undefined) throw new Error("settings are only valid when action=create or action=start");
      args.push(name);
      const res = await executeArgs(args, ctx, opts, 30_000);
      if (!res.isError && getSessionSandbox(ctx, input) === name) {
        setSessionSandbox(ctx, input, undefined);
      }
      return res;
    }));

  return tools;
}
