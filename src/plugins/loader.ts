// Plugin loader: loads plugins from configuration and file paths.
//
// Configuration (in .nakata/settings.json; legacy .svelka settings are still read):
//   {
//     "plugins": [
//       "./path/to/plugin.ts",
//       "npm-package-name",
//       { "id": "inline", "path": "./inline-plugin.ts" }
//     ]
//   }
//
// Plugins are loaded in order and registered with the plugin manager.

import { pluginManager, type Plugin, type PluginFactory } from "./plugin.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PluginConfig {
  /** Plugin path or package name */
  path?: string;
  /** Plugin ID (for inline config) */
  id?: string;
  /** Whether to enable this plugin */
  enabled?: boolean;
  /** Plugin-specific options */
  options?: Record<string, unknown>;
}

export type PluginConfigEntry = string | PluginConfig;

export interface PluginLoadOptions {
  /** Maximum wall-clock time for the complete configured plugin batch. */
  timeoutMs?: number;
}

const DEFAULT_LOAD_CONCURRENCY = 32;

async function awaitUntilDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  label: string,
): Promise<T> {
  const remaining = deadline - Date.now();
  // Prevent unhandled rejections if the underlying promise rejects after timing out.
  promise.catch(() => {});
  if (remaining <= 0) throw new Error(`${label} timed out`);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out`)),
          remaining,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type PreparedPluginOutcome =
  | { status: "ok"; path: string; plugin: Plugin; state: Record<string, unknown> }
  | { status: "null"; path: string }
  | { status: "error"; path: string; error: unknown }
  | { status: "budget-exhausted"; path: string };

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export class PluginLoader {
  private loaded = new Set<string>();

  /**
   * Load plugins from configuration concurrently (bounded pool) and commit
   * registrations/hooks in deterministic config order. Optional timeout bounds
   * the whole batch while isolating individual plugin failures/timeouts.
   */
  async loadFromConfig(
    config: PluginConfigEntry[],
    options: PluginLoadOptions = {},
  ): Promise<void> {
    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.max(0, options.timeoutMs)
        : undefined;
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;

    // Resolve and deduplicate eligible plugin paths in deterministic config order.
    const pendingPaths: string[] = [];
    const seenPaths = new Set<string>();
    for (const entry of config) {
      const pluginConfig = typeof entry === "string" ? { path: entry } : entry;
      if (pluginConfig.enabled === false) continue;

      const path = pluginConfig.path ?? pluginConfig.id;
      if (!path) continue;
      if (this.loaded.has(path) || seenPaths.has(path)) continue;

      seenPaths.add(path);
      pendingPaths.push(path);
    }

    if (pendingPaths.length === 0) return;

    if (deadline !== undefined && Date.now() >= deadline) {
      console.error("Plugin startup budget exhausted; remaining plugins were skipped.");
      return;
    }

    const outcomes = new Array<PreparedPluginOutcome>(pendingPaths.length);
    let nextIndex = 0;
    const concurrency = Math.min(pendingPaths.length, DEFAULT_LOAD_CONCURRENCY);

    const runWorker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= pendingPaths.length) return;
        const path = pendingPaths[index]!;

        if (deadline !== undefined && Date.now() >= deadline) {
          outcomes[index] = { status: "budget-exhausted", path };
          continue;
        }

        try {
          const plugin = deadline === undefined
            ? await this.loadPlugin(path)
            : await awaitUntilDeadline(
                this.loadPlugin(path),
                deadline,
                `Plugin "${path}" load`,
              );

          if (!plugin) {
            outcomes[index] = { status: "null", path };
            continue;
          }

          if (pluginManager.has(plugin.id)) {
            throw new Error(`Plugin "${plugin.id}" is already registered`);
          }

          const activationTimeoutMs =
            deadline === undefined ? undefined : deadline - Date.now();
          if (activationTimeoutMs !== undefined && activationTimeoutMs <= 0) {
            throw new Error(`Plugin "${path}" startup timed out`);
          }

          const state = await pluginManager.activateIsolated(plugin, {
            activationTimeoutMs,
          });
          outcomes[index] = { status: "ok", path, plugin, state };
        } catch (error) {
          outcomes[index] = { status: "error", path, error };
        }
      }
    };

    await Promise.allSettled(
      Array.from({ length: concurrency }, () => runWorker()),
    );

    // Commit registrations and hooks strictly in config order.
    let loggedBudgetExhausted = false;
    for (const outcome of outcomes) {
      if (!outcome) continue;
      if (outcome.status === "budget-exhausted") {
        if (!loggedBudgetExhausted) {
          console.error("Plugin startup budget exhausted; remaining plugins were skipped.");
          loggedBudgetExhausted = true;
        }
        continue;
      }
      if (outcome.status === "error") {
        console.error(`Failed to load plugin "${outcome.path}":`, outcome.error);
        continue;
      }
      if (outcome.status === "null") {
        continue;
      }
      try {
        pluginManager.registerActivated(outcome.plugin, outcome.state);
        this.loaded.add(outcome.path);
      } catch (err) {
        console.error(`Failed to load plugin "${outcome.path}":`, err);
      }
    }
  }

  /** Load a single plugin from a path */
  async loadPlugin(path: string): Promise<Plugin | null> {
    const mod = await import(path);
    const factory: PluginFactory = mod.default ?? mod;

    if (typeof factory !== "function") {
      console.error(`Plugin "${path}" does not export a function`);
      return null;
    }

    const plugin = await factory();
    return plugin;
  }

  /** Unload one plugin by its configured path or registered plugin ID. */
  async unloadPlugin(pathOrId: string): Promise<void> {
    const plugins = pluginManager.getPlugins();
    const plugin =
      plugins.find(item => item.id === pathOrId) ??
      plugins.find(item => item.id.includes(pathOrId));
    if (plugin) await pluginManager.unregister(plugin.id);
    this.loaded.delete(pathOrId);
  }

  /** Unload all loaded plugins */
  async unloadAll(): Promise<void> {
    for (const path of this.loaded) {
      // Try to find plugin by path pattern
      const plugins = pluginManager.getPlugins();
      for (const plugin of plugins) {
        if (plugin.id.includes(path)) {
          await pluginManager.unregister(plugin.id);
        }
      }
    }
    this.loaded.clear();
  }
}

// Singleton plugin loader
export const pluginLoader = new PluginLoader();

/**
 * Load every plugin configured in `settings.plugins` into the shared manager.
 * Tolerant of absent/invalid config (an empty or missing list is a no-op).
 * Returns the count actually loaded, for diagnostics and tests.
 */
export async function loadConfiguredPlugins(
  config: unknown,
  _cwd: string,
  options: PluginLoadOptions = {},
): Promise<number> {
  const entries: PluginConfigEntry[] = (Array.isArray(config) ? config : []).map((entry) => {
    if (typeof entry === "string") return entry;
    if (typeof entry !== "object" || entry === null) return "";
    return {
      id: entry.id,
      path: entry.path,
      enabled: entry.enabled,
    } satisfies PluginConfig;
  });
  if (entries.length === 0) return 0;

  const before = pluginManager.getPlugins().length;
  await pluginLoader.loadFromConfig(entries, options);
  return pluginManager.getPlugins().length - before;
}
