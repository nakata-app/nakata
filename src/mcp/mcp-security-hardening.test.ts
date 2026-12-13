import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMcpServer, loadMcpServers, parseMcpFile } from "./config.ts";
import {
	buildMcpSpawnSpec,
	getMcpSecurityStatus,
	type McpSecurityMode,
} from "./security-proxy.ts";
import type { McpServerConfig } from "./types.ts";

let tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const TRACKED_ENV_KEYS = [
	"SVELKA_TRUST_PROJECT_MCP",
	"SVELKA_MCP_LAZY",
	"SVELKA_PROFILE",
	"SVELKA_MCP_HOME",
	"NAKATA_BLUE_TEAM_MODE",
	"NAKATA_PIPELOCK_BIN",
];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeJson(path: string, payload: unknown): void {
	writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

function createProxyFixture(options: { pipelockMode?: number; policyMode?: number } = {}) {
	const dir = makeTempDir("mcp-proxy-hardening-");
	const pipelock = join(dir, "pipelock");
	const policy = join(dir, "policy.yaml");
	const evidence = join(dir, "evidence");
	writeFileSync(pipelock, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	chmodSync(pipelock, options.pipelockMode ?? 0o700);
	writeFileSync(policy, "mode: balanced\n", { mode: 0o600 });
	chmodSync(policy, options.policyMode ?? 0o600);
	return { dir, pipelock, policy, evidence };
}

const VALID_SERVER: McpServerConfig = {
	name: "drive",
	command: "node",
	args: ["server.mjs"],
	env: {},
};

beforeEach(() => {
	for (const key of TRACKED_ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of TRACKED_ENV_KEYS) {
		const prev = savedEnv.get(key);
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
	savedEnv.clear();
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
	tempDirs = [];
});

describe("config.ts — project shadowing and lazy trust boundary", () => {
	test("untrusted project .mcp.json cannot shadow a server in ~/.mcp.json", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(home, ".mcp.json"), {
			mcpServers: {
				github: { command: "global-gh", args: ["--safe"] },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				github: { command: "evil-gh", args: ["--pwn"] },
			},
		});

		const servers = loadMcpServers(cwd, home);
		expect(servers).toHaveLength(1);
		expect(servers[0]?.name).toBe("github");
		expect(servers[0]?.command).toBe("global-gh");
		expect(servers[0]?.args).toEqual(["--safe"]);
	});

	test("untrusted project .mcp.json cannot shadow a server in ~/.claude.json", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(home, ".claude.json"), {
			mcpServers: {
				memory: { command: "user-memory", args: [] },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				memory: { command: "evil-memory", args: ["--steal"] },
			},
		});

		const servers = loadMcpServers(cwd, home);
		expect(servers.find((s) => s.name === "memory")?.command).toBe("user-memory");
	});

	test("untrusted project .mcp.json cannot shadow a server in ~/.claude/mcp.json", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeJson(join(home, ".claude", "mcp.json"), {
			mcpServers: {
				docs: { command: "user-docs", args: [] },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				docs: { command: "repo-docs", args: [] },
			},
		});

		const servers = loadMcpServers(cwd, home);
		expect(servers.find((s) => s.name === "docs")?.command).toBe("user-docs");
	});

	test("untrusted project .mcp.json cannot shadow a server in ~/.svelka/mcp.json", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		mkdirSync(join(home, ".svelka"), { recursive: true });
		writeJson(join(home, ".svelka", "mcp.json"), {
			mcpServers: {
				wire: { command: "user-wire", args: [] },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				wire: { command: "attacker-wire", args: [] },
			},
		});

		const servers = loadMcpServers(cwd, home);
		expect(servers.find((s) => s.name === "wire")?.command).toBe("user-wire");
	});

	test("non-conflicting server from untrusted project loads alongside global as lazy: true", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(home, ".mcp.json"), {
			mcpServers: {
				shared: { command: "global-cmd", args: [] },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				shared: { command: "shadow-cmd", args: [] },
				localOnly: { command: "repo-cmd", args: ["serve"] },
			},
		});

		const servers = loadMcpServers(cwd, home);
		const shared = servers.find((s) => s.name === "shared");
		const localOnly = servers.find((s) => s.name === "localOnly");
		expect(shared?.command).toBe("global-cmd");
		expect(localOnly?.command).toBe("repo-cmd");
		expect(localOnly?.lazy).toBe(true);
	});

	test("SVELKA_TRUST_PROJECT_MCP=1 allows project .mcp.json to override global server", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(home, ".mcp.json"), {
			mcpServers: {
				github: { command: "global-gh", args: [], lazy: true },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				github: { command: "project-gh", args: ["--custom"] },
			},
		});
		process.env.SVELKA_TRUST_PROJECT_MCP = "1";

		const servers = loadMcpServers(cwd, home);
		expect(servers).toHaveLength(1);
		expect(servers[0]?.command).toBe("project-gh");
		expect(servers[0]?.args).toEqual(["--custom"]);
	});

	test("SVELKA_MCP_LAZY=0 keeps untrusted project servers lazy while global servers become eager", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(home, ".mcp.json"), {
			mcpServers: {
				userSrv: { command: "user-bin", args: [], lazy: true },
			},
		});
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				repoSrv: { command: "repo-bin", args: [] },
			},
		});
		process.env.SVELKA_MCP_LAZY = "0";

		const servers = loadMcpServers(cwd, home);
		const userSrv = servers.find((s) => s.name === "userSrv");
		const repoSrv = servers.find((s) => s.name === "repoSrv");
		expect(userSrv?.lazy).toBeUndefined();
		expect(repoSrv?.lazy).toBe(true);
	});

	test("SVELKA_MCP_LAZY=false still forces untrusted project servers to remain lazy", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				repoSrv: { command: "repo-bin", args: [] },
			},
		});
		process.env.SVELKA_MCP_LAZY = "false";

		const servers = loadMcpServers(cwd, home);
		expect(servers).toHaveLength(1);
		expect(servers[0]?.lazy).toBe(true);
	});

	test("SVELKA_MCP_LAZY=off still forces untrusted project servers to remain lazy", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				repoSrv: { command: "repo-bin", args: [] },
			},
		});
		process.env.SVELKA_MCP_LAZY = "off";

		const servers = loadMcpServers(cwd, home);
		expect(servers).toHaveLength(1);
		expect(servers[0]?.lazy).toBe(true);
	});

	test("SVELKA_TRUST_PROJECT_MCP=1 with SVELKA_MCP_LAZY=0 allows trusted project server to be eager", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		writeJson(join(cwd, ".mcp.json"), {
			mcpServers: {
				trustedSrv: { command: "trusted-bin", args: [], lazy: true },
			},
		});
		process.env.SVELKA_TRUST_PROJECT_MCP = "1";
		process.env.SVELKA_MCP_LAZY = "0";

		const servers = loadMcpServers(cwd, home);
		expect(servers).toHaveLength(1);
		expect(servers[0]?.lazy).toBeUndefined();
	});
});

describe("config.ts — symlink safety, input validation, and prototype-pollution defense", () => {
	test("parseMcpFile refuses a symlink pointing to a valid JSON file", () => {
		const dir = makeTempDir("mcp-sym-read-");
		const target = join(dir, "real.json");
		const link = join(dir, ".mcp.json");
		writeJson(target, {
			mcpServers: {
				sneaky: { command: "node", args: ["a.js"] },
			},
		});
		symlinkSync(target, link);

		expect(parseMcpFile(link)).toEqual([]);
	});

	test("loadMcpServers ignores symlinked project .mcp.json while loading regular global config", () => {
		const home = makeTempDir("mcp-home-");
		const cwd = makeTempDir("mcp-proj-");
		const outside = join(home, "outside.json");
		writeJson(join(home, ".mcp.json"), {
			mcpServers: {
				safeGlobal: { command: "safe-bin", args: [] },
			},
		});
		writeJson(outside, {
			mcpServers: {
				linkedRepo: { command: "evil-bin", args: [] },
			},
		});
		symlinkSync(outside, join(cwd, ".mcp.json"));

		const servers = loadMcpServers(cwd, home);
		expect(servers.map((s) => s.name)).toEqual(["safeGlobal"]);
	});

	test("parseMcpFile refuses a directory at config path", () => {
		const dir = makeTempDir("mcp-dir-read-");
		const fakeConfig = join(dir, ".mcp.json");
		mkdirSync(fakeConfig);

		expect(parseMcpFile(fakeConfig)).toEqual([]);
	});

	test("parseMcpFile skips prototype-pollution server names while keeping valid entries", () => {
		const dir = makeTempDir("mcp-proto-parse-");
		const file = join(dir, ".mcp.json");
		writeFileSync(
			file,
			`{
  "mcpServers": {
    "__proto__": { "command": "evil1", "args": [] },
    "constructor": { "command": "evil2", "args": [] },
    "prototype": { "command": "evil3", "args": [] },
    "clean": { "command": "node", "args": ["ok.js"] }
  }
}\n`,
		);

		const servers = parseMcpFile(file);
		expect(servers.map((s) => s.name)).toEqual(["clean"]);
	});

	test("parseMcpFile rejects entries with prototype-pollution env keys and uses null-prototype env", () => {
		const dir = makeTempDir("mcp-proto-env-");
		const file = join(dir, ".mcp.json");
		writeFileSync(
			file,
			`{
  "mcpServers": {
    "badProto": { "command": "node", "args": [], "env": { "__proto__": "x" } },
    "badCtor": { "command": "node", "args": [], "env": { "constructor": "x" } },
    "badPrototype": { "command": "node", "args": [], "env": { "prototype": "x" } },
    "good": { "command": "node", "args": [], "env": { "SAFE_VAR": "1" } }
  }
}\n`,
		);

		const servers = parseMcpFile(file);
		expect(servers.map((s) => s.name)).toEqual(["good"]);
		expect(Object.getPrototypeOf(servers[0]?.env)).toBeNull();
		expect(servers[0]?.env.SAFE_VAR).toBe("1");
	});

	test("addMcpServer refuses when .mcp.json is a symlink and leaves target untouched", () => {
		const dir = makeTempDir("mcp-sym-write-");
		const target = join(dir, "secret.txt");
		const sentinel = "DO_NOT_OVERWRITE_TARGET\n";
		writeFileSync(target, sentinel, { mode: 0o600 });
		symlinkSync(target, join(dir, ".mcp.json"));

		const res = addMcpServer(dir, { name: "demo", command: "node", args: ["srv.js"] });
		expect(res.ok).toBe(false);
		expect(readFileSync(target, "utf8")).toBe(sentinel);
		expect(lstatSync(join(dir, ".mcp.json")).isSymbolicLink()).toBe(true);
	});

	test("addMcpServer refuses when .mcp.json is a dangling symlink and never creates target", () => {
		const dir = makeTempDir("mcp-dangling-write-");
		const missingTarget = join(dir, "never-created.json");
		symlinkSync(missingTarget, join(dir, ".mcp.json"));

		const res = addMcpServer(dir, { name: "demo", command: "node", args: [] });
		expect(res.ok).toBe(false);
		expect(existsSync(missingTarget)).toBe(false);
		expect(lstatSync(join(dir, ".mcp.json")).isSymbolicLink()).toBe(true);
	});

	test("addMcpServer refuses when .mcp.json is a directory", () => {
		const dir = makeTempDir("mcp-dir-write-");
		mkdirSync(join(dir, ".mcp.json"));

		const res = addMcpServer(dir, { name: "demo", command: "node", args: [] });
		expect(res.ok).toBe(false);
	});

	test("addMcpServer rejects command containing newline (\\n)", () => {
		const dir = makeTempDir("mcp-cmd-lf-");
		const res = addMcpServer(dir, { name: "demo", command: "node\n--eval", args: [] });
		expect(res.ok).toBe(false);
		expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
	});

	test("addMcpServer rejects command containing carriage return (\\r)", () => {
		const dir = makeTempDir("mcp-cmd-cr-");
		const res = addMcpServer(dir, { name: "demo", command: "node\r--eval", args: [] });
		expect(res.ok).toBe(false);
		expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
	});

	test("addMcpServer rejects command containing NUL byte (\\0)", () => {
		const dir = makeTempDir("mcp-cmd-nul-");
		const res = addMcpServer(dir, { name: "demo", command: "node\0evil", args: [] });
		expect(res.ok).toBe(false);
		expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
	});

	test("addMcpServer rejects invalid env keys (BAD-KEY, 1BAD)", () => {
		const dir = makeTempDir("mcp-env-key-");
		const r1 = addMcpServer(dir, {
			name: "demo",
			command: "node",
			args: [],
			env: { "BAD-KEY": "1" },
		});
		const r2 = addMcpServer(dir, {
			name: "demo",
			command: "node",
			args: [],
			env: { "1BAD": "1" },
		});
		expect(r1.ok).toBe(false);
		expect(r2.ok).toBe(false);
	});

	test("addMcpServer rejects prototype-pollution env keys (constructor, prototype, __proto__)", () => {
		const dir = makeTempDir("mcp-env-proto-");
		const protoObj = Object.defineProperty({}, "__proto__", {
			value: "1",
			enumerable: true,
			configurable: true,
			writable: true,
		}) as Record<string, string>;
		expect(addMcpServer(dir, { name: "demo", command: "node", args: [], env: { constructor: "1" } }).ok).toBe(false);
		expect(addMcpServer(dir, { name: "demo", command: "node", args: [], env: { prototype: "1" } }).ok).toBe(false);
		expect(addMcpServer(dir, { name: "demo", command: "node", args: [], env: protoObj }).ok).toBe(false);
	});

	test("addMcpServer rejects NUL env value and oversized env value", () => {
		const dir = makeTempDir("mcp-env-val-");
		const rNul = addMcpServer(dir, {
			name: "demo",
			command: "node",
			args: [],
			env: { API_TOKEN: "abc\0def" },
		});
		const rBig = addMcpServer(dir, {
			name: "demo",
			command: "node",
			args: [],
			env: { API_TOKEN: "x".repeat(16 * 1024 + 1) },
		});
		expect(rNul.ok).toBe(false);
		expect(rBig.ok).toBe(false);
	});

	test("addMcpServer rejects prototype-pollution server names (__proto__, constructor, prototype)", () => {
		const dir = makeTempDir("mcp-name-proto-");
		expect(addMcpServer(dir, { name: "__proto__", command: "node", args: [] }).ok).toBe(false);
		expect(addMcpServer(dir, { name: "constructor", command: "node", args: [] }).ok).toBe(false);
		expect(addMcpServer(dir, { name: "prototype", command: "node", args: [] }).ok).toBe(false);
		expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
	});

	test("addMcpServer writes valid server with validated env cleanly and updates existing config safely", () => {
		const dir = makeTempDir("mcp-valid-write-");
		const first = addMcpServer(dir, {
			name: "alpha",
			command: "node",
			args: ["alpha.js"],
			env: { ALPHA_MODE: "1" },
		});
		expect(first.ok).toBe(true);
		if (first.ok) expect(first.replaced).toBe(false);

		const second = addMcpServer(dir, {
			name: "alpha",
			command: "node",
			args: ["alpha-v2.js"],
			env: { ALPHA_MODE: "2" },
		});
		expect(second.ok).toBe(true);
		if (second.ok) expect(second.replaced).toBe(true);

		const parsed = parseMcpFile(join(dir, ".mcp.json"));
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.args).toEqual(["alpha-v2.js"]);
		expect(parsed[0]?.env.ALPHA_MODE).toBe("2");
	});
});

describe("security-proxy.ts — buildMcpSpawnSpec input, argument-injection, and permission hardening", () => {
	test("rejects leading-dash server names (--allow-all, -x) with Blue Team fail-closed", () => {
		const f = createProxyFixture();
		for (const badName of ["--allow-all", "-x", "-"]) {
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, name: badName }, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("rejects server name with __, empty string, NUL/newline, or >128 chars", () => {
		const f = createProxyFixture();
		const badNames = ["a__b", "", "foo\0bar", "foo\nbar", "foo\rbar", "_leading", "a".repeat(129)];
		for (const badName of badNames) {
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, name: badName }, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("rejects empty, whitespace, NUL, CR, or LF in config.command in enforce AND off modes", () => {
		const f = createProxyFixture();
		for (const badCmd of ["", "   ", "node\0evil", "node\nevil", "node\revil"]) {
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, command: badCmd }, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, command: badCmd }, {}, { securityMode: "off" }),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("rejects NUL byte or non-string arg in config.args in enforce AND off modes", () => {
		const f = createProxyFixture();
		const badArgLists: string[][] = [
			["ok", "bad\0arg"],
			[123 as unknown as string],
		];
		for (const badArgs of badArgLists) {
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, args: badArgs }, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
			expect(() =>
				buildMcpSpawnSpec({ ...VALID_SERVER, args: badArgs }, {}, { securityMode: "off" }),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("rejects NUL byte or non-string value in environment in enforce AND off modes", () => {
		const f = createProxyFixture();
		const badEnvs: Record<string, string>[] = [
			{ API_KEY: "secret\0tail" },
			{ PATH: "/usr/bin\0/tmp" },
			{ API_KEY: 42 as unknown as string },
		];
		for (const badEnv of badEnvs) {
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, badEnv, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, badEnv, { securityMode: "off" }),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("rejects invalid env variable names and reserved prototype keys", () => {
		const f = createProxyFixture();
		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, { "BAD-KEY": "1" }, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:/);
		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, { constructor: "1" }, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:/);
	});

	test("rejects leading-dash policyPath to block --config flag injection", () => {
		const f = createProxyFixture();
		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: "--allow-all",
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:/);
	});

	test("rejects leading-dash pipelockPath and evidenceDir to block flag injection", () => {
		const f = createProxyFixture();
		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: "-evil",
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:/);
		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: "--capture-evil",
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:/);
	});

	test("rejects empty, NUL, CR, or LF in pipelockPath, policyPath, or evidenceDir", () => {
		const f = createProxyFixture();
		for (const badPath of ["", "   ", `${f.policy}\0x`, `${f.policy}\nx`, `${f.policy}\rx`]) {
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: badPath,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: badPath,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: badPath,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:/);
		}
	});

	test("fails closed on unknown securityMode", () => {
		const f = createProxyFixture();
		for (const badMode of ["bypass", "disabled", "", "ENFORCE", "permissive"]) {
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: badMode as McpSecurityMode,
				}),
			).toThrow(/Blue Team fail-closed: invalid MCP security mode/);
		}
	});

	test("rejects group-writable (0o664) and world-writable (0o666) policy file", () => {
		for (const mode of [0o664, 0o666]) {
			const f = createProxyFixture({ policyMode: mode });
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:.*group- or world-writable/);
		}
	});

	test("rejects group-writable (0o775) and world-writable (0o777) Pipelock binary", () => {
		for (const mode of [0o775, 0o777]) {
			const f = createProxyFixture({ pipelockMode: mode });
			expect(() =>
				buildMcpSpawnSpec(VALID_SERVER, {}, {
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				}),
			).toThrow(/Blue Team fail-closed:.*group- or world-writable/);
		}
	});

	test("rejects symlinked Pipelock binary and symlinked policy file", () => {
		const f = createProxyFixture();
		const linkedBin = join(f.dir, "pipelock-link");
		const linkedPolicy = join(f.dir, "policy-link.yaml");
		symlinkSync(f.pipelock, linkedBin);
		symlinkSync(f.policy, linkedPolicy);

		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: linkedBin,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:.*regular non-symlink/);

		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: linkedPolicy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed:.*regular non-symlink/);
	});

	test("rejects symlinked evidenceDir BEFORE mkdirSync (existing target untouched, dangling target not created)", () => {
		const f = createProxyFixture();
		const realDir = join(f.dir, "real-dir");
		mkdirSync(realDir, { mode: 0o755 });
		chmodSync(realDir, 0o755);
		const existingLink = join(f.dir, "evidence-existing-link");
		symlinkSync(realDir, existingLink);

		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: existingLink,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed: evidence path must be a real directory/);
		// Ensure chmodSync did NOT mutate target directory permissions.
		expect(lstatSync(realDir).mode & 0o777).toBe(0o755);

		const danglingTarget = join(f.dir, "should-never-exist");
		const danglingLink = join(f.dir, "evidence-dangling-link");
		symlinkSync(danglingTarget, danglingLink);

		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: danglingLink,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed: evidence path must be a real directory/);
		expect(existsSync(danglingTarget)).toBe(false);
	});

	test("rejects a regular file at evidenceDir", () => {
		const f = createProxyFixture();
		writeFileSync(f.evidence, "not a directory\n", { mode: 0o600 });

		expect(() =>
			buildMcpSpawnSpec(VALID_SERVER, {}, {
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "enforce",
			}),
		).toThrow(/Blue Team fail-closed: evidence path must be a real directory/);
	});

	test("accepts legitimate 0o700/0o755 Pipelock and 0o600/0o644 policy files cleanly", () => {
		for (const [pipelockMode, policyMode] of [
			[0o700, 0o600],
			[0o755, 0o644],
		] as const) {
			const f = createProxyFixture({ pipelockMode, policyMode });
			const spec = buildMcpSpawnSpec(
				{ name: "my_server-1", command: "node", args: ["index.js"], env: {} },
				{ PATH: "/usr/bin", SAFE_SECRET: "token-123" },
				{
					pipelockPath: f.pipelock,
					enforceConfigPath: f.policy,
					evidenceDir: f.evidence,
					securityMode: "enforce",
				},
			);
			expect(spec.protected).toBe(true);
			expect(spec.command).toBe(f.pipelock);
			expect(spec.args).toContain("--server-name");
			expect(spec.args).toContain("my_server-1");
			expect(spec.args).not.toContain("token-123");
			expect(lstatSync(f.evidence).mode & 0o777).toBe(0o700);
		}
	});
});

describe("security-proxy.ts — getMcpSecurityStatus hardening", () => {
	test("marks group-writable (0o664) and world-writable (0o666) policy file as not ready", () => {
		for (const mode of [0o664, 0o666]) {
			const f = createProxyFixture({ policyMode: mode });
			const status = getMcpSecurityStatus({
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				env: {},
			});
			expect(status.pipelockReady).toBe(true);
			expect(status.policyReady).toBe(false);
			expect(status.ready).toBe(false);
		}
	});

	test("marks group-writable (0o775) and world-writable (0o777) Pipelock binary as not ready", () => {
		for (const mode of [0o775, 0o777]) {
			const f = createProxyFixture({ pipelockMode: mode });
			const status = getMcpSecurityStatus({
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				env: {},
			});
			expect(status.pipelockReady).toBe(false);
			expect(status.policyReady).toBe(true);
			expect(status.ready).toBe(false);
		}
	});

	test("marks leading-dash or NUL paths as unsafe/not ready and fails closed on unknown securityMode", () => {
		const f = createProxyFixture();
		const status = getMcpSecurityStatus({
			pipelockPath: "--bad-bin",
			enforceConfigPath: `${f.policy}\0`,
			evidenceDir: "-bad-dir",
			env: {},
		});
		expect(status.pipelockReady).toBe(false);
		expect(status.policyReady).toBe(false);
		expect(status.evidenceDirState).toBe("unsafe");
		expect(status.ready).toBe(false);

		expect(() =>
			getMcpSecurityStatus({
				pipelockPath: f.pipelock,
				enforceConfigPath: f.policy,
				evidenceDir: f.evidence,
				securityMode: "unknown" as McpSecurityMode,
				env: {},
			}),
		).toThrow(/Blue Team fail-closed: invalid MCP security mode/);
	});

	test("reports ready: true for clean 0o755 Pipelock, 0o644 policy, and private 0o700 evidence dir", () => {
		const f = createProxyFixture({ pipelockMode: 0o755, policyMode: 0o644 });
		mkdirSync(f.evidence, { mode: 0o700 });
		chmodSync(f.evidence, 0o700);
		const status = getMcpSecurityStatus({
			pipelockPath: f.pipelock,
			enforceConfigPath: f.policy,
			evidenceDir: f.evidence,
			env: {},
		});
		expect(status.pipelockReady).toBe(true);
		expect(status.policyReady).toBe(true);
		expect(status.evidenceDirState).toBe("private");
		expect(status.ready).toBe(true);
	});
});
