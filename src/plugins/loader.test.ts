import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pluginManager } from "./plugin.ts";
import { loadConfiguredPlugins, pluginLoader } from "./loader.ts";

const definePluginPath = join(import.meta.dir, "plugin.ts");

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "svelka-plugin-test-"));
});

afterEach(async () => {
	await pluginLoader.unloadAll();
	for (const p of pluginManager.getPlugins()) {
		await pluginManager.unregister(p.id);
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("loadConfiguredPlugins", () => {
	test("loads an inline plugin file from settings.plugins", async () => {
		const pluginPath = join(dir, "hello-plugin.ts");
		writeFileSync(
			pluginPath,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "hello",
	name: "Hello",
	version: "1.0.0",
	hooks: [
		{
			event: "PreToolUse",
			handler: async () => ({ decision: "block", reason: "hello guard" }),
		},
	],
});
`,
		);
		const loaded = await loadConfiguredPlugins([pluginPath], dir);
		expect(loaded).toBe(1);
		const plugins = pluginManager.getPlugins();
		expect(plugins).toHaveLength(1);
		expect(plugins[0]!.id).toBe("hello");
	});

	test("empty or missing config is a no-op", async () => {
		expect(await loadConfiguredPlugins(undefined, dir)).toBe(0);
		expect(await loadConfiguredPlugins([], dir)).toBe(0);
		expect(pluginManager.getPlugins()).toHaveLength(0);
	});

	test("disabled plugins are skipped", async () => {
		const pluginPath = join(dir, "off-plugin.ts");
		writeFileSync(
			pluginPath,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({ id: "off", name: "Off", version: "1.0.0" });
`,
		);
		const loaded = await loadConfiguredPlugins([{ path: pluginPath, enabled: false }], dir);
		expect(loaded).toBe(0);
		expect(pluginManager.getPlugins()).toHaveLength(0);
	});

	test("loaded plugin hooks are reachable through the manager", async () => {
		const pluginPath = join(dir, "reach-plugin.ts");
		writeFileSync(
			pluginPath,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "reach",
	name: "Reach",
	version: "1.0.0",
	hooks: [
		{
			event: "PreToolUse",
			handler: async () => ({ decision: "block", reason: "reachable" }),
		},
	],
});
`,
		);
		await loadConfiguredPlugins([pluginPath], dir);
		const handlers = pluginManager.getHandlers("PreToolUse");
		expect(handlers).toHaveLength(1);
		expect(handlers[0]!.pluginId).toBe("reach");
	});
	test("bounded startup skips a factory that never settles", async () => {
		const pluginPath = join(dir, "hung-factory.ts");
		writeFileSync(
			pluginPath,
			`
export default async function () {
	await new Promise(() => {});
}
`,
		);
		const started = Date.now();
		const loaded = await loadConfiguredPlugins([pluginPath], dir, { timeoutMs: 25 });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(loaded).toBe(0);
		expect(pluginManager.getPlugins()).toHaveLength(0);
	});

	test("activation timeout rolls back plugin hooks before startup continues", async () => {
		const pluginPath = join(dir, "hung-activate.ts");
		writeFileSync(
			pluginPath,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "hung-activate",
	name: "Hung Activate",
	version: "1.0.0",
	hooks: [
		{
			event: "PreToolUse",
			handler: async () => ({ decision: "block", reason: "must be rolled back" }),
		},
	],
	activate: async () => {
		await new Promise(() => {});
	},
});
`,
		);
		const started = Date.now();
		const loaded = await loadConfiguredPlugins([pluginPath], dir, { timeoutMs: 25 });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(loaded).toBe(0);
		expect(pluginManager.getPlugins()).toHaveLength(0);
		expect(pluginManager.getHandlers("PreToolUse")).toHaveLength(0);
	});

});
