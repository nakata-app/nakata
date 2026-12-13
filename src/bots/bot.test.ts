import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCoreRegistry } from "../cli/registry-setup.ts";
import { activeLessons, bashNotice, botCommand, botPolicy, botRunArgs, containsStateDir, LEAN_TOOLS, routinesOf, runsLean, untrustedInputs, validateBot, type Bot } from "./bot.ts";

const bot = (overrides: Partial<Bot> = {}): Bot => ({
	name: "t1",
	role: "test role",
	rules: { do: ["Read"], ask: [], never: [] },
	...overrides,
});
const home = () => mkdtempSync(join(tmpdir(), "bot-test-"));
const argAfter = (args: string[], name: string) => args[args.indexOf(name) + 1];

test("bot runs continue that bot's own session so it keeps its thread", () => {
	// Each bot owns its cwd (bots/work/<name>); --continue appends there and
	// starts fresh when the bot has no prior session.
	const args = botRunArgs(bot(), "selam", { cwd: "/tmp/b" });
	expect(args).toContain("--continue");
	expect(argAfter(args, "--output-format")).toBe("stream-json");
});

test("scope is default closed: only do + ask tools exist, and none means none", () => {
	const scoped = botRunArgs(bot({ rules: { do: ["Read", "Write"], ask: ["Bash"], never: ["WebFetch"] } }), "x", { cwd: "/w/b" });
	expect(argAfter(scoped, "--only-tools")).toBe("Read,Write,Bash");
	// Writes are allowed only inside the bot's folder; ask tools are not pre-allowed.
	expect(argAfter(scoped, "--allowedTools")).toBe("Read,Write(//w/b/**)");
	expect(argAfter(scoped, "--disallowedTools")).toBe("WebFetch");
	expect(argAfter(scoped, "--permission-mode")).toBe("default");
	const bare = botRunArgs(bot({ rules: { do: [], ask: [], never: [] } }), "x", { cwd: "/w/b" });
	expect(argAfter(bare, "--only-tools")).toBe("none");
	expect(bare).not.toContain("--allowedTools");
	expect(validateBot(bot({ rules: { do: [], ask: [], never: [] } }), home())).toBeNull();
});

test("a bot that talks to others gets BotSend, and its policy queues outward actions", () => {
	const b = bot({ talksTo: ["writer"], rules: { do: ["Bash"], ask: ["Write"], never: [] } });
	expect(argAfter(botRunArgs(b, "x", { cwd: "/w" }), "--only-tools")).toBe("Bash,Write,BotSend");
	const policy = botPolicy(b, "20261030-030000-abcd", "/h");
	expect(policy.askTools).toEqual(["Write"]);
	expect(policy.approvalDir).toBe("/h/.nakata/bots/approvals");
	expect(policy.approvalTimeoutMs).toBe(60 * 60_000);
	expect(policy.askPatterns.some((p) => p.why.includes("pushes"))).toBe(true);
	expect(argAfter(botRunArgs(b, "x", { cwd: "/w", policyPath: "/p.json" }), "--bot-policy")).toBe("/p.json");
});

test("Bash asks when untrusted text can steer the bot, unless the owner trusts it", () => {
	const policy = (b: Bot, trigger?: string) => botPolicy(b, "20261030-030000-abcd", "/h", trigger);
	const bashAsks = (b: Bot, trigger?: string) => policy(b, trigger).askPatterns.some((p) => p.tool === "^Bash$" && !p.match);
	const shell = bot({ rules: { do: ["Bash", "Read"], ask: [], never: [] } });
	expect(bashAsks(shell)).toBe(false);
	expect(bashAsks(shell, "whatsapp")).toBe(false); // the owner's own chat
	expect(bashAsks(shell, "inbox")).toBe(true);
	expect(bashNotice(shell)).toBeNull();
	const web = bot({ rules: { do: ["Bash", "WebFetch"], ask: ["Write"], never: [] } });
	expect(bashAsks(web)).toBe(true);
	expect(policy(web).askTools).toEqual(["Write"]);
	expect(policy(web).askPatterns.at(-1)!.why).toBe("is a shell command, and this bot reads untrusted input");
	expect(bashNotice(web)).toContain("asks before each command because this bot reads WebFetch");
	expect(bashAsks(bot({ rules: { do: ["Bash"], ask: ["WebSearch"], never: [] } }), "schedule")).toBe(true);
	const trusted = { ...web, trustBash: true };
	expect(bashAsks(trusted, "inbox")).toBe(false);
	expect(bashNotice(trusted)).toStartWith("warning: Bash runs without asking although this bot reads WebFetch");
	expect(untrustedInputs(bot({ rules: { do: ["WebSearch"], ask: [], never: [] } }), "inbox")).toEqual(["WebSearch", "inbox messages"]);
});

test("a legacy schedule reads as one routine; routines are validated", () => {
	expect(routinesOf(bot({ schedule: "0 9 * * *", task: "brief" }))).toEqual([{ id: "default", cron: "0 9 * * *", task: "brief", catchup: "once" }]);
	const h = home();
	expect(validateBot(bot({ routines: [{ id: "a", cron: "*/15 9-17 * * 1-5", task: "check" }] }), h)).toBeNull();
	expect(validateBot(bot({ routines: [{ id: "a", cron: "61 * * * *", task: "x" }] }), h)).toContain("minute");
	expect(validateBot(bot({ routines: [{ id: "a", task: "x" }] }), h)).toContain("either a cron");
	expect(validateBot(bot({ routines: [{ id: "a", cron: "* * * * *", task: "x" }, { id: "a", cron: "0 1 * * *", task: "y" }] }), h)).toContain("duplicate");
	expect(validateBot(bot({ talksTo: ["t1"] }), h)).toContain("talksTo");
	expect(validateBot(bot({ cwd: "relative/dir" }), h)).toContain("absolute");
	expect(validateBot(bot({ rules: { do: ["Bash"], ask: [], never: ["Bash"] } }), h)).toContain("never");
});

test("learned lessons ride along in the bot's system prompt, best first, retired ones out", () => {
	const b = {
		...bot(),
		lessons: [
			{ text: "Cite a source for every claim", wins: 3, losses: 0 },
			{ text: "Never answer in English", wins: 0, losses: 4, active: false },
			{ text: "Keep it to two sentences", wins: 1, losses: 0 },
		],
	};
	const prompt = argAfter(botRunArgs(b, "selam", { cwd: "/w" }), "--append-system-prompt")!;
	expect(prompt).toContain("Lessons learned");
	expect(prompt.indexOf("Cite a source")).toBeLessThan(prompt.indexOf("two sentences"));
	expect(prompt).not.toContain("Never answer in English");
	expect(prompt).toContain("Outward actions");
	expect(activeLessons({ ...b, learn: false })).toEqual([]);
});

test("bot runs are run by this same engine unless NAKATA_BIN says otherwise", () => {
	const saved = process.env.NAKATA_BIN;
	delete process.env.NAKATA_BIN;
	try {
		expect(botCommand("/Applications/Nakata.app/Contents/MacOS/nakata", "/$bunfs/root/nakata")).toEqual(["/Applications/Nakata.app/Contents/MacOS/nakata"]);
		expect(botCommand("/Users/x/.bun/bin/bun", "/w/bin/nakata.ts")).toEqual(["/Users/x/.bun/bin/bun", "/w/bin/nakata.ts"]);
		process.env.NAKATA_BIN = "/opt/nakata";
		expect(botCommand("/Users/x/.bun/bin/bun", "/w/bin/nakata.ts")).toEqual(["/opt/nakata"]);
	} finally {
		if (saved === undefined) delete process.env.NAKATA_BIN;
		else process.env.NAKATA_BIN = saved;
	}
});

test("bots on core tools run lean; any other tool, or lean: false, keeps the full prompt", () => {
	const saved = process.env.NAKATA_BOT_NAME;
	process.env.NAKATA_BOT_NAME = "t1"; // BotSend joins the lean registry inside a bot run
	try {
		expect([...LEAN_TOOLS].sort()).toEqual(buildCoreRegistry().all().map((t) => t.name).sort());
	} finally {
		if (saved === undefined) delete process.env.NAKATA_BOT_NAME;
		else process.env.NAKATA_BOT_NAME = saved;
	}
	expect(runsLean(bot({ rules: { do: [], ask: [], never: [] } }))).toBe(true);
	expect(botRunArgs(bot({ rules: { do: ["Bash", "Read"], ask: ["Write"], never: [] } }), "x", { cwd: "/w" })).toContain("--lean");
	expect(runsLean(bot({ rules: { do: ["Agent"], ask: [], never: [] } }))).toBe(false);
	expect(runsLean(bot({ rules: { do: ["mcp__github__get_issue"], ask: [], never: [] } }))).toBe(false);
	expect(botRunArgs(bot({ lean: false }), "x", { cwd: "/w" })).not.toContain("--lean");
});

test("a bot's folder may not contain Nakata's own state, where it could rewrite its rules", () => {
	expect(containsStateDir("/Users/me", "/Users/me")).toBe(true);
	expect(containsStateDir("/Users/me/", "/Users/me")).toBe(true);
	expect(containsStateDir("/", "/Users/me")).toBe(true);
	expect(containsStateDir("/Users/me/.nakata/bots/work/x", "/Users/me")).toBe(false);
	expect(containsStateDir("/Users/me/Projects/site", "/Users/me")).toBe(false);
	const h = home();
	expect(validateBot(bot({ cwd: h }), h)).toContain("~/.nakata");
	expect(validateBot(bot({ cwd: join(h, "Projects") }), h)).toBeNull();
});
