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

	test("loads plugins concurrently while preserving deterministic config order, state handoff, and error isolation", async () => {
		const paths: string[] = [];

		// Plugin 0: slowest (45ms) — must STILL register first!
		const p0 = join(dir, "p0-slow.ts");
		writeFileSync(
			p0,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "p0-slow",
	name: "Slow",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async (ctx) => ({ reason: String(ctx.state.tag) }) }],
	activate: async (ctx) => {
		await new Promise((r) => setTimeout(r, 45));
		ctx.state.tag = "from-p0";
	},
});
`,
		);
		paths.push(p0);

		// Plugin 1: activation throws — must be isolated and leave no hooks behind.
		const p1 = join(dir, "p1-fail.ts");
		writeFileSync(
			p1,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "p1-fail",
	name: "Fail",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async () => ({ reason: "must-not-register" }) }],
	activate: async () => {
		await new Promise((r) => setTimeout(r, 5));
		throw new Error("boom during activate");
	},
});
`,
		);
		paths.push(p1);

		// Plugin 2: fastest (5ms) — finishes before p0, must STILL register AFTER p0.
		const p2 = join(dir, "p2-fast.ts");
		writeFileSync(
			p2,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "p2-fast",
	name: "Fast",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async (ctx) => ({ reason: String(ctx.state.tag) }) }],
	activate: async (ctx) => {
		await new Promise((r) => setTimeout(r, 5));
		ctx.state.tag = "from-p2";
	},
});
`,
		);
		paths.push(p2);

		// Plugin 3: duplicate plugin ID of p2 from a different file — must be rejected cleanly.
		const p3 = join(dir, "p3-dup-id.ts");
		writeFileSync(
			p3,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "p2-fast",
	name: "Dup",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async () => ({ reason: "dup-must-not-register" }) }],
});
`,
		);
		paths.push(p3);

		// Plugin 4: medium (20ms).
		const p4 = join(dir, "p4-mid.ts");
		writeFileSync(
			p4,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "p4-mid",
	name: "Mid",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async (ctx) => ({ reason: String(ctx.state.tag) }) }],
	activate: async (ctx) => {
		await new Promise((r) => setTimeout(r, 20));
		ctx.state.tag = "from-p4";
	},
});
`,
		);
		paths.push(p4);

		const loaded = await loadConfiguredPlugins(paths, dir);
		expect(loaded).toBe(3);
		expect(pluginManager.getPlugins().map((p) => p.id)).toEqual(["p0-slow", "p2-fast", "p4-mid"]);
		expect(pluginManager.getHandlers("PreToolUse").map((h) => h.pluginId)).toEqual([
			"p0-slow",
			"p2-fast",
			"p4-mid",
		]);

		// Verify isolated activation state handed off to hooks intact and in config order.
		const results = await pluginManager.executeHook(
			"PreToolUse",
			{ sessionId: "s1", cwd: dir },
			{ toolName: "Read" },
		);
		expect(results.map((r) => r.reason)).toEqual(["from-p0", "from-p2", "from-p4"]);
	});

	test("a hanging plugin under timeoutMs does not starve healthy concurrent siblings", async () => {
		const hung = join(dir, "hung-sibling.ts");
		writeFileSync(
			hung,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "hung-sibling",
	name: "Hung",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async () => ({ reason: "never" }) }],
	activate: async () => { await new Promise(() => {}); },
});
`,
		);
		const healthy = join(dir, "healthy-sibling.ts");
		writeFileSync(
			healthy,
			`
import { definePlugin } from "${definePluginPath}";
export default definePlugin({
	id: "healthy-sibling",
	name: "Healthy",
	version: "1.0.0",
	hooks: [{ event: "PreToolUse", handler: async () => ({ reason: "ok" }) }],
	activate: async () => { await new Promise((r) => setTimeout(r, 5)); },
});
`,
		);

		const started = Date.now();
		const loaded = await loadConfiguredPlugins([hung, healthy], dir, { timeoutMs: 60 });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(loaded).toBe(1);
		expect(pluginManager.getPlugins().map((p) => p.id)).toEqual(["healthy-sibling"]);
		expect(pluginManager.getHandlers("PreToolUse").map((h) => h.pluginId)).toEqual(["healthy-sibling"]);
	});

});
