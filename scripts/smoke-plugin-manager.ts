#!/usr/bin/env bun
// Unit smoke for PluginManager (previously untested). A third-party plugin
// registers hooks; the manager must isolate a throwing handler (one bad plugin
// cannot break the others or the turn), keep register/unregister symmetric,
// honor the toolFilter, and reject duplicate ids.

import { type Plugin, type PluginContext, PluginManager } from "../src/plugins/plugin.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

const ctx = (): PluginContext => ({ sessionId: "s", cwd: "/tmp", state: {}, log: () => {} });

async function main(): Promise<void> {
	// 1. register + executeHook runs the handler and collects its output.
	{
		const mgr = new PluginManager();
		let ran = false;
		const p: Plugin = {
			id: "a", name: "A", version: "1",
			hooks: [{ event: "PreToolUse", handler: async () => { ran = true; return { decision: "approve" } as never; } }],
		};
		await mgr.register(p);
		const out = await mgr.executeHook("PreToolUse", ctx(), { toolName: "Bash" });
		check("registered hook runs", ran);
		check("hook output is collected", out.length === 1);
	}

	// 2. duplicate id is rejected.
	{
		const mgr = new PluginManager();
		const p: Plugin = { id: "dup", name: "D", version: "1" };
		await mgr.register(p);
		let threw = false;
		try { await mgr.register({ id: "dup", name: "D2", version: "1" }); } catch { threw = true; }
		check("duplicate plugin id is rejected", threw);
	}

	// 3. a THROWING handler is isolated: it must not break sibling handlers.
	{
		const mgr = new PluginManager();
		let siblingRan = false;
		await mgr.register({ id: "bad", name: "Bad", version: "1",
			hooks: [{ event: "PreToolUse", handler: async () => { throw new Error("boom"); } }] });
		await mgr.register({ id: "good", name: "Good", version: "1",
			hooks: [{ event: "PreToolUse", handler: async () => { siblingRan = true; return undefined; } }] });
		const out = await mgr.executeHook("PreToolUse", ctx(), { toolName: "Bash" });
		check("a throwing handler does not break siblings", siblingRan);
		check("throwing handler contributes no output", out.length === 0);
	}

	// 4. toolFilter gates the handler.
	{
		const mgr = new PluginManager();
		let ran = 0;
		await mgr.register({ id: "f", name: "F", version: "1",
			hooks: [{ event: "PreToolUse", toolFilter: "Edit", handler: async () => { ran++; return undefined; } }] });
		await mgr.executeHook("PreToolUse", ctx(), { toolName: "Bash" });
		check("toolFilter skips a non-matching tool", ran === 0);
		await mgr.executeHook("PreToolUse", ctx(), { toolName: "Edit" });
		check("toolFilter runs on a matching tool", ran === 1);
	}

	// 5. unregister removes the plugin AND its hooks (symmetric).
	{
		const mgr = new PluginManager();
		let ran = false;
		await mgr.register({ id: "u", name: "U", version: "1",
			hooks: [{ event: "PreToolUse", handler: async () => { ran = true; return undefined; } }] });
		await mgr.unregister("u");
		check("unregister removes the plugin", mgr.getPlugins().length === 0);
		await mgr.executeHook("PreToolUse", ctx(), { toolName: "Bash" });
		check("unregistered plugin's hook no longer runs", !ran);
	}

	// 6. deactivate is called on unregister.
	{
		const mgr = new PluginManager();
		let deactivated = false;
		await mgr.register({ id: "d", name: "D", version: "1", deactivate: async () => { deactivated = true; } });
		await mgr.unregister("d");
		check("deactivate is called on unregister", deactivated);
	}

	// 7. unregister of an unknown id is a safe no-op.
	{
		const mgr = new PluginManager();
		let threw = false;
		try { await mgr.unregister("ghost"); } catch { threw = true; }
		check("unregister of unknown id does not throw", !threw);
	}

	console.error(`\nsmoke-plugin-manager: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-plugin-manager] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
