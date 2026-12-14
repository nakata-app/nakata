#!/usr/bin/env bun
// Smoke tests for src/commands/builtin/install-github.ts
// Hermetic: tests URL generation with/without env overrides, content shape.

import { installGithubCommand } from "../src/commands/builtin/install-github.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const FAKE_CTX = {
	cwd: "/tmp",
	sessionId: "12345678-1234-4234-8234-cafe00000005",
	sessionPath: "/tmp/sess.jsonl",
	model: "test",
	settings: {},
	toolNames: [] as string[],
	commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
};

// metadata
check("name: install-github",    installGithubCommand.name === "install-github");
check("type: local",             installGithubCommand.type === "local");
check("description non-empty",   installGithubCommand.description.length > 0);

// default URL (no env override)
delete process.env["SVELKA_GITHUB_APP_INSTALL_URL"];
delete process.env["SVELKA_GITHUB_APP_SLUG"];
const r = await installGithubCommand.execute({ args: [], raw: "/install-github" }, FAKE_CTX);
check("default URL: has github.com/apps", r.content.includes("github.com/apps"));
check("default URL: has /installations/new", r.content.includes("installations/new"));
check("default URL: no isError",          !r.isError);
check("default URL: has capability list", r.content.includes("/review-pr") || r.content.includes("review"));

// custom slug via env
process.env["SVELKA_GITHUB_APP_SLUG"] = "my-custom-app";
const r2 = await installGithubCommand.execute({ args: [], raw: "/install-github" }, FAKE_CTX);
check("slug env: URL contains custom slug", r2.content.includes("my-custom-app"));
delete process.env["SVELKA_GITHUB_APP_SLUG"];

// full URL override via env
process.env["SVELKA_GITHUB_APP_INSTALL_URL"] = "https://custom-install.example.com/gh";
const r3 = await installGithubCommand.execute({ args: [], raw: "/install-github" }, FAKE_CTX);
check("full URL override: uses custom URL", r3.content.includes("custom-install.example.com"));
delete process.env["SVELKA_GITHUB_APP_INSTALL_URL"];

// args are accepted (no crash)
const r4 = await installGithubCommand.execute({ args: ["extra"], raw: "/install-github extra" }, FAKE_CTX);
check("extra args: no crash", typeof r4.content === "string");

console.error(`\nsmoke-install-github: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
