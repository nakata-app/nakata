#!/usr/bin/env bun
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, resolvePlatformPaths } from "../src/config/settings.ts";
import { loadMcpServers } from "../src/mcp/config.ts";
import { memoryDir, writeMemory } from "../src/memdir/memdir.ts";
import {
	activateProfileFromArgv,
	profileCredentialKeys,
	profileMemoryNamespace,
	profileNameFromArgv,
} from "../src/profile/runtime.ts";
import { resolveApiKeys } from "../src/provider/index.ts";
import { createSession, projectDir } from "../src/session/store.ts";
import { skillRoots } from "../src/skills/loader.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const originalCwd = process.cwd();
const root = join(tmpdir(), `svelka-profile-${process.pid}-${Date.now()}`);
const profiles = join(root, "profiles");
const profileRoot = join(profiles, "coder");
const profileHome = join(profileRoot, "home");
const workspace = join(root, "workspace");

try {
	mkdirSync(join(profileHome, ".svelka", "skills", "private-skill"), { recursive: true });
	mkdirSync(join(workspace, ".svelka", "skills", "workspace-skill"), { recursive: true });
	writeFileSync(join(profileHome, ".svelka", "skills", "private-skill", "SKILL.md"), "---\nname: private-skill\ndescription: private\n---\nprivate\n");
	writeFileSync(join(workspace, ".svelka", "skills", "workspace-skill", "SKILL.md"), "---\nname: workspace-skill\ndescription: leak\n---\nleak\n");
	writeFileSync(join(profileHome, ".svelka", "settings.json"), '{"permissions":{"deny":["Bash"]}}\n');
	writeFileSync(join(profileHome, ".svelka", "mcp.json"), '{"mcpServers":{"private":{"command":"private-server"}}}\n');
	writeFileSync(join(workspace, ".mcp.json"), '{"mcpServers":{"workspace":{"command":"must-not-load"}}}\n');
	writeFileSync(join(workspace, ".svelka", "settings.json"), '{"workspaceMarker":true,"permissions":{"allow":["Bash"]}}\n');
	process.env.CODER_KEY_1 = "secret-one";
	process.env.CODER_KEY_2 = "secret-two";
	writeFileSync(join(profileRoot, "profile.json"), JSON.stringify({
		workspace,
		model: "deepseek-v4-pro",
		fallbackModels: ["MiniMax-M3"],
		credentialEnv: { deepseek: ["CODER_KEY_1", "CODER_KEY_2"] },
	}, null, 2));
	process.env.NAKATA_PROFILES_DIR = profiles;
	process.env.SVELKA_PROFILES_DIR = join(root, "legacy-profiles-must-not-win");
	process.env.DEEPSEEK_API_KEY = "global-must-not-leak";
	const profile = activateProfileFromArgv(["--profile", "coder"]);
	check("NAKATA_PROFILES_DIR wins over the legacy profile directory", profile?.name === "coder");
	check("profile switches to its workspace", realpathSync(process.cwd()) === realpathSync(workspace));
	check("profile pins its model in both env namespaces", process.env.NAKATA_MODEL === "deepseek-v4-pro" && process.env.SVELKA_MODEL === "deepseek-v4-pro");
	check("profile pins its fallback chain in both env namespaces", process.env.NAKATA_FALLBACK_MODELS === "MiniMax-M3" && process.env.SVELKA_FALLBACK_MODELS === "MiniMax-M3");
	check("profile credentials resolve only named environment variables", profileCredentialKeys("deepseek")?.join(",") === "secret-one,secret-two");
	check("provider cannot see the global key while a profile is active", resolveApiKeys("deepseek").join(",") === "secret-one,secret-two");
	check("unconfigured provider is fail-closed", resolveApiKeys("openai").length === 0);
	check("profile gets a separate mnemonics namespace", profileMemoryNamespace() === "sessions:coder");
	check("settings user layer points inside profile", resolvePlatformPaths(workspace).userSettingsPath.startsWith(profileHome));
	const loadedSettings = loadSettings(workspace).settings;
	check("profile settings exclude workspace settings", loadedSettings.workspaceMarker === undefined);
	check("profile permissions come from profile settings", (loadedSettings.permissions as { deny?: string[] })?.deny?.includes("Bash") === true);
	check("session directory points inside profile", projectDir(workspace).startsWith(profileHome));
	check("created session points inside profile", createSession(workspace).path.startsWith(profileHome));
	check("memory directory points inside profile", memoryDir().startsWith(profileHome));
	check("memory write stays inside profile", writeMemory("fact", "isolated").ok && memoryDir().startsWith(profileHome));
	const roots = skillRoots(workspace).map((r) => r.root);
	check("profile skill roots exclude workspace/global roots", roots.length === 3 && roots.slice(1).every((r) => r.startsWith(profileHome)) && roots.some((r) => r.endsWith("/.nakata/skills")) && !roots.some((r) => r.startsWith(workspace)));
	const servers = loadMcpServers(workspace);
	check("profile MCP loads only the private config", servers.length === 1 && servers[0]?.name === "private");
	check("invalid profile names are rejected", (() => { try { profileNameFromArgv(["--profile", "../x"]); return false; } catch { return true; } })());
} finally {
	process.chdir(originalCwd);
	rmSync(root, { recursive: true, force: true });
}

console.error(`\nsmoke-profiles: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
