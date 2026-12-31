// Svelka plugin system.
//
// A plugin is a TypeScript/JavaScript module that registers hooks and
// extends Svelka's functionality. Plugins build on top of the existing
// hook system but provide a higher-level API.
//
// Plugin structure:
//   - id: unique identifier
//   - name: display name
//   - version: semver string
//   - hooks: array of hook registrations
//   - activate: called when the plugin is loaded
//
// Usage:
//   import { definePlugin } from "./plugin.ts";
//   export default definePlugin({
//     id: "my-plugin",
//     name: "My Plugin",
//     version: "1.0.0",
//     hooks: [
//       { event: "PreToolUse", handler: async (ctx) => { ... } }
//     ],
//   });

import type { HookEvent, HookJsonOutput } from "../hooks/types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PluginContext {
  /** Current session ID */
  sessionId: string;
  /** Current working directory */
  cwd: string;
  /** Plugin's own state (persisted across hooks) */
  state: Record<string, unknown>;
  /** Log a message to the plugin's output */
  log: (message: string) => void;
}

export interface HookHandler {
  /** The hook event to listen for */
  event: HookEvent;
  /** Optional tool name filter (for PreToolUse/PostToolUse) */
  toolFilter?: string;
  /** The handler function */
  handler: (
    ctx: PluginContext,
    input: Record<string, unknown>,
  ) => Promise<HookJsonOutput | void>;
}

export interface Plugin {
  /** Unique identifier (e.g., "my-company/my-plugin") */
  id: string;
  /** Display name */
  name: string;
  /** Semver version string */
  version: string;
  /** Human-readable description */
  description?: string;
  /** Hook registrations */
  hooks?: HookHandler[];
  /** Called once when the plugin is first loaded */
  activate?: (ctx: PluginContext) => Promise<void>;
  /** Called when the plugin is unloaded */
  deactivate?: () => Promise<void>;
}

export type PluginFactory = () => Plugin | Promise<Plugin>;

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

export function definePlugin(factory: Plugin | PluginFactory): PluginFactory {
  return typeof factory === "function" ? factory : () => factory;
}

// ---------------------------------------------------------------------------
// Plugin Manager
// ---------------------------------------------------------------------------

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${label} timed out`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  // Prevent unhandled rejections if the underlying promise rejects after timing out.
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class PluginManager {
  private plugins = new Map<string, Plugin>();
  private hookHandlers = new Map<HookEvent, Array<{
    pluginId: string;
    handler: HookHandler;
  }>>();
  private pluginStates = new Map<string, Record<string, unknown>>();

  /** Check whether a plugin ID is already registered. */
  has(pluginId: string): boolean {
    return this.plugins.has(pluginId);
  }

  /**
   * Run a plugin's `activate()` callback in isolation without mutating the
   * manager's registry or hook tables yet. Used by concurrent batch loaders so
   * activation I/O overlaps while registration/hooks commit in deterministic
   * config order without leaking hooks on failure or timeout.
   */
  async activateIsolated(
    plugin: Plugin,
    options: { activationTimeoutMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const state: Record<string, unknown> = {};
    if (!plugin.activate) return state;

    const ctx: PluginContext = {
      sessionId: process.env.SVELKA_SESSION_ID ?? "unknown",
      cwd: process.cwd(),
      state,
      log: (message: string) => {
        ctxLog(`[${plugin.id}] ${message}`);
      },
    };
    const activation = Promise.resolve().then(() => plugin.activate!(ctx));
    const timeoutMs = options.activationTimeoutMs;
    if (timeoutMs === undefined) {
      await activation;
    } else {
      await awaitWithTimeout(
        activation,
        timeoutMs,
        `Plugin "${plugin.id}" activation`,
      );
    }
    return state;
  }

  /**
   * Commit a previously activated plugin and its isolated state into the
   * registry and hook tables synchronously in deterministic order.
   */
  registerActivated(plugin: Plugin, state: Record<string, unknown>): void {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }

    this.plugins.set(plugin.id, plugin);
    this.pluginStates.set(plugin.id, state);

    if (plugin.hooks) {
      for (const hook of plugin.hooks) {
        const handlers = this.hookHandlers.get(hook.event) ?? [];
        handlers.push({ pluginId: plugin.id, handler: hook });
        this.hookHandlers.set(hook.event, handlers);
      }
    }
  }

  /** Register a plugin. Activation failures/timeouts roll registration back. */
  async register(
    plugin: Plugin,
    options: { activationTimeoutMs?: number } = {},
  ): Promise<void> {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }

    this.plugins.set(plugin.id, plugin);

    // Register hooks
    if (plugin.hooks) {
      for (const hook of plugin.hooks) {
        const handlers = this.hookHandlers.get(hook.event) ?? [];
        handlers.push({ pluginId: plugin.id, handler: hook });
        this.hookHandlers.set(hook.event, handlers);
      }
    }

    // Call activate if provided. A failed activation must not leave hooks or
    // registry state behind; the loader may continue fail-soft after this.
    try {
      if (plugin.activate) {
        const ctx = this.createContext(
          plugin.id,
          process.env.SVELKA_SESSION_ID ?? "unknown",
          process.cwd(),
        );
        const activation = plugin.activate(ctx);
        const timeoutMs = options.activationTimeoutMs;
        if (timeoutMs === undefined) {
          await activation;
        } else {
          await awaitWithTimeout(
            activation,
            timeoutMs,
            `Plugin "${plugin.id}" activation`,
          );
        }
      }
    } catch (err) {
      this.removeRegistration(plugin);
      throw err;
    }
  }

  /** Unregister a plugin */
  async unregister(pluginId: string): Promise<void> {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) return;

    // Call deactivate if provided
    if (plugin.deactivate) {
      await plugin.deactivate();
    }

    this.removeRegistration(plugin);
  }

  /** Remove registry + hook state without invoking lifecycle callbacks. */
  private removeRegistration(plugin: Plugin): void {
    if (plugin.hooks) {
      for (const hook of plugin.hooks) {
        const handlers = this.hookHandlers.get(hook.event) ?? [];
        const filtered = handlers.filter((h) => h.pluginId !== plugin.id);
        // Drop the entry entirely when no handlers remain, rather than leaving
        // an empty array behind (otherwise repeated register/unregister cycles
        // accumulate dead event keys in the map).
        if (filtered.length > 0) this.hookHandlers.set(hook.event, filtered);
        else this.hookHandlers.delete(hook.event);
      }
    }

    this.plugins.delete(plugin.id);
    this.pluginStates.delete(plugin.id);
  }

  /** Get all registered plugins */
  getPlugins(): Plugin[] {
    return Array.from(this.plugins.values());
  }

  /** Get handlers for a specific hook event */
  getHandlers(event: HookEvent): Array<{
    pluginId: string;
    handler: HookHandler;
  }> {
    return this.hookHandlers.get(event) ?? [];
  }

  /** Execute all handlers for a hook event */
  async executeHook(
    event: HookEvent,
    ctx: { sessionId: string; cwd: string },
    input: Record<string, unknown>,
  ): Promise<HookJsonOutput[]> {
    const handlers = this.getHandlers(event);
    const results: HookJsonOutput[] = [];

    for (const { pluginId, handler } of handlers) {
      // Skip if tool filter doesn't match
      if (
        handler.toolFilter &&
        (input.toolName ?? input.tool_name) !== handler.toolFilter
      ) {
        continue;
      }

      try {
        const pluginCtx = this.createContext(pluginId, ctx.sessionId, ctx.cwd);
        const result = await handler.handler(pluginCtx, input);
        if (result) {
          results.push(result);
        }
      } catch (err) {
        ctxLog(`Plugin "${pluginId}" hook error: ${err}`);
      }
    }

    return results;
  }

  private createContext(
    pluginId: string,
    sessionId: string,
    cwd: string,
  ): PluginContext {
    let state = this.pluginStates.get(pluginId);
    if (!state) {
      state = {};
      this.pluginStates.set(pluginId, state);
    }
    return {
      sessionId,
      cwd,
      state,
      log: (message: string) => {
        ctxLog(`[${pluginId}] ${message}`);
      },
    };
  }
}

function ctxLog(message: string): void {
  console.log(message);
}

// Singleton plugin manager
export const pluginManager = new PluginManager();
