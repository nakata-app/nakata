import { expect, test } from "bun:test";
import { checkPermission } from "../permission/engine.ts";
import type { PermissionConfig } from "../permission/types.ts";
import { allowedToolRules, outwardAskPatterns, outwardReason } from "./scope.ts";

const bash = (command: string) => ({ command });

test("outward shell actions are recognized; local work is not", () => {
	for (const command of [
		"git push origin main",
		"cd repo && git push",
		"rm -rf build",
		"ls; rm notes.txt",
		"find . -name '*.log' -delete",
		"git reset --hard HEAD~1",
		"curl -s -X POST https://api.example.com/x -d '{}'",
		"curl --data 'a=1' https://x.y",
		"curl -s -X POST localhost:8080/api/send -H 'Content-Type: application/json' -d '{}'",
		"gh pr create --fill",
		"gh api repos/x/y/issues",
		"npm publish",
		"ssh host uptime",
		"wrangler deploy",
		"gh auth login",
		"osascript -e 'tell application \"Messages\" to send \"hi\"'",
		"python3 -c \"import urllib.request; urllib.request.urlopen('https://x.y', b'data')\"",
		"node -e \"fetch('https://x.y', {method: 'POST', body: 'x'})\"",
		"echo secret | nc example.com 80",
	]) {
		expect([command, outwardReason("Bash", bash(command))]).not.toEqual([command, null]);
	}
	for (const command of ["git status", "git log --oneline -5", "ls -la", "curl -s https://example.com", "cat README.md", "npm test", "grep -rn rm src", "git rm --cached x", "python3 -c 'print(1+1)'", "node -e 'console.log(2)'", "bun test"]) {
		expect([command, outwardReason("Bash", bash(command))]).toEqual([command, null]);
	}
	expect(outwardReason("mcp__claude_ai_Gmail__send_message", { to: "x" })).not.toBeNull();
	expect(outwardReason("mcp__claude_ai_Gmail__search_threads", { q: "x" })).toBeNull();
	expect(outwardReason("WebFetch", { url: "https://x" })).toBeNull();
});

const config = (extra: Partial<PermissionConfig> = {}): PermissionConfig => ({
	mode: "default",
	allow: ["Bash", "Write(//w/bot/**)"],
	onlyTools: ["Bash", "Write", "Read"],
	askPatterns: outwardAskPatterns(),
	...extra,
});
const ctx = { cwd: "/w/bot" };

test("an allowed tool still asks for an outward action, and deny still outranks the ask", () => {
	expect(checkPermission("Bash", bash("ls"), config(), ctx).behavior).toBe("allow");
	const push = checkPermission("Bash", bash("git push"), config(), ctx);
	expect(push.behavior).toBe("ask");
	expect(push.behavior === "ask" && push.note).toContain("pushes");
	// Even bypass mode cannot skip the owner on an outward action.
	expect(checkPermission("Bash", bash("rm -rf x"), config({ mode: "bypassPermissions" }), ctx).behavior).toBe("ask");
	expect(checkPermission("Bash", bash("git push"), config({ deny: ["Bash(git push:*)"] }), ctx).behavior).toBe("deny");
	// Outside the bot's scope the tool does not exist at all.
	expect(checkPermission("WebFetch", { url: "https://x" }, config(), ctx).behavior).toBe("deny");
});

test("file writes are allowed in the bot's folder and ask anywhere else", () => {
	const rules = allowedToolRules(["Read", "Write"], "/w/bot/");
	expect(rules).toEqual(["Read", "Write(//w/bot/**)"]);
	const c = config({ allow: rules });
	expect(checkPermission("Write", { file_path: "/w/bot/notes.md", content: "x" }, c, ctx).behavior).toBe("allow");
	expect(checkPermission("Write", { file_path: "/Users/someone/.zshrc", content: "x" }, c, ctx).behavior).toBe("ask");
});

test("ask tools are whole-tool asks even for read-only tools", () => {
	const c = config({ allow: [], rules: { toolRules: [{ toolName: "Read", behavior: "ask" }] } });
	expect(checkPermission("Read", { file_path: "/w/bot/a" }, c, { ...ctx, toolIsReadOnly: () => true } as never).behavior).toBe("ask");
});
