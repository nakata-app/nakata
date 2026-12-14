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
import { readEnterpriseSecurityPreference } from "../security/enterprise-activation.ts";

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
  /** Test seam for an isolated persistent Enterprise Security preference file. */
  enterpriseActivationFile?: string;
}

async function awaitUntilDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  label: string,
): Promise<T> {
  const remaining = deadline - Date.now();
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

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export class PluginLoader {
  private loaded = new Set<string>();

  /** Load plugins from configuration. Optional timeout bounds the whole batch. */
  async loadFromConfig(
    config: PluginConfigEntry[],
    options: PluginLoadOptions = {},
  ): Promise<void> {
    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.max(0, options.timeoutMs)
        : undefined;
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;

    for (const entry of config) {
      if (deadline !== undefined && Date.now() >= deadline) {
        console.error("Plugin startup budget exhausted; remaining plugins were skipped.");
        break;
      }
      const pluginConfig = typeof entry === "string"
        ? { path: entry }
        : entry;

      if (pluginConfig.enabled === false) continue;

      const path = pluginConfig.path ?? pluginConfig.id;
      if (!path) continue;

      if (this.loaded.has(path)) continue;

      try {
        const plugin = deadline === undefined
          ? await this.loadPlugin(path)
          : await awaitUntilDeadline(
              this.loadPlugin(path),
              deadline,
              `Plugin "${path}" load`,
            );
        if (plugin) {
          const activationTimeoutMs =
            deadline === undefined ? undefined : deadline - Date.now();
          if (activationTimeoutMs !== undefined && activationTimeoutMs <= 0) {
            throw new Error(`Plugin "${path}" startup timed out`);
          }
          await pluginManager.register(plugin, { activationTimeoutMs });
          this.loaded.add(path);
        }
      } catch (err) {
        console.error(`Failed to load plugin "${path}":`, err);
      }
    }
  }

  /** Load a single plugin from a path */
  async loadPlugin(path: string): Promise<Plugin | null> {
    // Built-in first-party plugins are resolved from the Nakata package itself.
    // They are opt-in through the persistent Enterprise preference (or the legacy settings entry) and never loaded by default.
    const mod = path === "nakata-enterprise-security"
      ? await import("./enterprise-security.ts")
      : await import(path);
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
    const plugin = pluginManager.getPlugins().find(item => item.id === pathOrId || item.id.includes(pathOrId));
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
  cwd: string,
  options: PluginLoadOptions = {},
): Promise<number> {
  const enterpriseRequired = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED === "1";
  const preference = readEnterpriseSecurityPreference(options.enterpriseActivationFile);
  const enterprisePreferenceOverridesSettings = preference.configured || preference.error !== undefined;
  const baseEntries: PluginConfigEntry[] = (Array.isArray(config) ? config : []).map((entry) => {
    if (typeof entry === "string") return entry;
    if (typeof entry !== "object" || entry === null) return "";
    return {
      id: entry.id,
      path: entry.path,
      enabled: entry.enabled,
    } satisfies PluginConfig;
  });
  let entries = baseEntries;
  if (enterpriseRequired || enterprisePreferenceOverridesSettings) {
    // A deliberate persisted choice supersedes stale settings.plugins entries.
    // MDM enforcement always wins over both the user's preference and settings.
    entries = entries.filter((entry) => {
      if (typeof entry === "string") return entry !== "nakata-enterprise-security";
      return entry.id !== "nakata-enterprise-security" && entry.path !== "nakata-enterprise-security";
    });
    if (enterpriseRequired || preference.enabled || preference.error !== undefined) {
      entries.push({ id: "nakata-enterprise-security", path: "nakata-enterprise-security", enabled: true });
    }
  }
  if (preference.error) {
    console.error("Enterprise Security activation preference is unsafe; loading the add-on fail-closed:", preference.error);
  }
  if (entries.length === 0 && !enterpriseRequired) return 0;

  const before = pluginManager.getPlugins().length;
  await pluginLoader.loadFromConfig(entries, options);
  return pluginManager.getPlugins().length - before;
}
