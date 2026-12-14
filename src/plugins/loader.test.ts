import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pluginManager } from "./plugin.ts";
import { readEnterpriseSecurityPreference, setEnterpriseSecurityPreference } from "../security/enterprise-activation.ts";
import { loadConfiguredPlugins, pluginLoader } from "./loader.ts";
import { enterprisePolicyStatus, isEnterpriseSecurityAddonActive, setEnterpriseIdentityGate } from "../security/enterprise-policy.ts";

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

	test("Nakata Enterprise Security is opt-in and can be disabled by unloading the plugin", async () => {
		expect(isEnterpriseSecurityAddonActive()).toBe(false);
		expect(enterprisePolicyStatus()).toMatchObject({ enabled: false, ready: true });
		const loaded = await loadConfiguredPlugins(["nakata-enterprise-security"], dir);
		expect(loaded).toBe(1);
		expect(isEnterpriseSecurityAddonActive()).toBe(true);
		expect(enterprisePolicyStatus()).toMatchObject({ enabled: true, ready: false });
		await pluginManager.unregister("nakata-enterprise-security");
		expect(isEnterpriseSecurityAddonActive()).toBe(false);
		expect(enterprisePolicyStatus()).toMatchObject({ enabled: false, ready: true });
	});


	test("loads Enterprise Security from its persistent preference without settings.plugins", async () => {
		const activationFile = join(dir, "enterprise", "activation.json");
		setEnterpriseSecurityPreference(true, activationFile);
		expect(await loadConfiguredPlugins(undefined, dir, { enterpriseActivationFile: activationFile })).toBe(1);
		expect(isEnterpriseSecurityAddonActive()).toBe(true);
		expect(readEnterpriseSecurityPreference(activationFile)).toMatchObject({ configured: true, enabled: true });
	});

	test("persistent disable overrides a stale enabled settings.plugins entry", async () => {
		const activationFile = join(dir, "enterprise", "activation.json");
		setEnterpriseSecurityPreference(false, activationFile);
		expect(await loadConfiguredPlugins(["nakata-enterprise-security"], dir, { enterpriseActivationFile: activationFile })).toBe(0);
		expect(isEnterpriseSecurityAddonActive()).toBe(false);
		expect(pluginManager.getPlugins().some(plugin => plugin.id === "nakata-enterprise-security")).toBe(false);
	});

	test("MDM-required mode overrides a persistent user disable", async () => {
		const activationFile = join(dir, "enterprise", "activation.json");
		setEnterpriseSecurityPreference(false, activationFile);
		const previous = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
		process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = "1";
		try {
			expect(await loadConfiguredPlugins(undefined, dir, { enterpriseActivationFile: activationFile })).toBe(1);
			expect(isEnterpriseSecurityAddonActive()).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
			else process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = previous;
		}
	});

	test("corrupt persistent activation state loads Enterprise Security fail-closed", async () => {
		const activationFile = join(dir, "enterprise", "activation.json");
		mkdirSync(join(dir, "enterprise"), { recursive: true, mode: 0o700 });
		writeFileSync(activationFile, "not-json", { mode: 0o600 });
		chmodSync(activationFile, 0o600);
		expect(await loadConfiguredPlugins(undefined, dir, { enterpriseActivationFile: activationFile })).toBe(1);
		expect(isEnterpriseSecurityAddonActive()).toBe(true);
		expect(readEnterpriseSecurityPreference(activationFile).error).toContain("JSON");
	});

	test("SCIM deprovisioning blocks the next protected tool attempt", async () => {
		const envKeys = [
			"NAKATA_ENTERPRISE_INTEGRATIONS_FILE",
			"NAKATA_ENTERPRISE_INTEGRATIONS_SHA256",
			"NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED",
			"NAKATA_ENTERPRISE_SECURITY_REQUIRED",
		];
		const saved = new Map(envKeys.map(key => [key, process.env[key]]));
		const storePath = join(dir, "scim-provisioning.json");
		const integrationsPath = join(dir, "integrations.json");
		const store = {
			version: 1,
			revision: 1,
			users: [{
				id: "deprovisioned-user",
				userName: "employee@example.test",
				active: false,
				meta: { resourceType: "User", created: new Date().toISOString(), lastModified: new Date().toISOString(), version: 'W/"1"' },
			}],
			groups: [],
		};
		const config = {
			version: 1,
			scimProvisioning: {
				enabled: true,
				required: true,
				tokenEnv: "SCIM_TEST_TOKEN",
				bindHost: "127.0.0.1",
				port: 8768,
				dataFile: storePath,
			},
		};
		writeFileSync(storePath, JSON.stringify(store), { mode: 0o600 });
		const configBytes = Buffer.from(JSON.stringify(config));
		writeFileSync(integrationsPath, configBytes, { mode: 0o600 });
		chmodSync(storePath, 0o600);
		chmodSync(integrationsPath, 0o600);
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_FILE = integrationsPath;
		process.env.NAKATA_ENTERPRISE_INTEGRATIONS_SHA256 = createHash("sha256").update(configBytes).digest("hex");
		delete process.env.NAKATA_ENTERPRISE_INTEGRATIONS_REQUIRED;
		delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
		setEnterpriseIdentityGate(true, true, undefined, Date.now() + 60_000, "employee@example.test");
		try {
			expect(await loadConfiguredPlugins(["nakata-enterprise-security"], dir)).toBe(1);
			const results = await pluginManager.executeHook(
				"PreToolUse",
				{ sessionId: "scim-revocation-test", cwd: dir },
				{ tool_name: "Bash" },
			);
			expect(results).toContainEqual(expect.objectContaining({
				decision: "block",
				reason: "SCIM user is not actively provisioned; tool execution was stopped.",
			}));
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	test("MDM-required Enterprise Security overrides a missing user plugin setting", async () => {
		const previous = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
		process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = "1";
		try {
			const loaded = await loadConfiguredPlugins(undefined, dir);
			expect(loaded).toBe(1);
			expect(isEnterpriseSecurityAddonActive()).toBe(true);
			expect(pluginManager.getPlugins().some(plugin => plugin.id === "nakata-enterprise-security")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED;
			else process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED = previous;
		}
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
