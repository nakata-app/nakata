import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_MARK } from "../../agent/secret-guard.ts";
import { appendMessage, createSession } from "../../session/store.ts";
import type { PersistedMessage } from "../../session/types.ts";
import type { CommandContext } from "../types.ts";
import {
	buildShareBundle,
	renderMarkdownToSafeHtml,
	runShareCommand,
	sanitizeForShare,
} from "./share.ts";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeCtx(cwd: string, sessionId = "share-test-12345678"): CommandContext {
	return {
		cwd,
		sessionId,
		sessionPath: join(cwd, `${sessionId}.jsonl`),
		model: "deepseek-v4.1-flash",
		settings: {},
		toolNames: ["Read", "Bash"],
		commands: [],
	};
}

const SAMPLE_MESSAGES: PersistedMessage[] = [
	{
		type: "user",
		timestamp: "2026-12-17T01:00:00.000Z",
		content: "Inspect auth.ts and check why tokens failed",
	},
	{
		type: "assistant",
		timestamp: "2026-12-17T01:00:05.000Z",
		thinking: "Checking .env revealed GEMINI_API_KEY=AIzaSyB1234567890abcdefghijklmnopqrstuvw",
		content: "Found a leaked key `sk-proj-abcdefghijklmnopqrstuvwxyz123456` and `npm_1234567890abcdefghijklmnop`.",
		toolCalls: [
			{
				id: "tc1",
				name: "Bash",
				input: { command: "curl -H 'Authorization: Bearer mysecrettoken1234567890abcdef' https://example.com" },
			},
		],
	},
	{
		type: "tool_result",
		timestamp: "2026-12-17T01:00:06.000Z",
		toolCallId: "tc1",
		toolName: "Bash",
		isError: false,
		content: "HTTP/2 200\nGITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD\n```sh\necho ok\n```",
	},
];

describe("sanitizeForShare", () => {
	test("redacts provider keys, npm tokens, bearer headers, and env assignments", () => {
		const raw = [
			"ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdefghijklmnop",
			"NPM=npm_1234567890abcdefghijklmnop",
			"GH=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
			"CUSTOM_SECRET=\"supersecretvalue12345\"",
			"safe commit hash deadbeef12345678",
		].join("\n");
		const res = sanitizeForShare(raw);
		expect(res.count).toBeGreaterThanOrEqual(4);
		expect(res.text).toContain(SECRET_MARK);
		expect(res.text).toContain("safe commit hash deadbeef12345678");
		expect(res.text).not.toContain("sk-ant-api03");
		expect(res.text).not.toContain("npm_1234567890");
		expect(res.text).not.toContain("ghp_1234567890");
		expect(res.text).not.toContain("supersecretvalue12345");
	});
});

describe("renderMarkdownToSafeHtml", () => {
	test("escapes HTML tags, blocks javascript links, and renders fenced code cleanly", () => {
		const md = [
			"Hello **world** and `<tag>`",
			"",
			"<script>alert(1)</script>",
			"[bad](javascript:alert(1)) and [good](https://github.com/nakata-app/nakata)",
			"",
			"```ts",
			"const x = '<unsafe>';",
			"```",
		].join("\n");
		const html = renderMarkdownToSafeHtml(md);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain('href="javascript:');
		expect(html).toContain('<a href="https://github.com/nakata-app/nakata"');
		expect(html).toContain('<div class="code-lang">ts</div>');
		expect(html).toContain("const x = &#39;&lt;unsafe&gt;&#39;;");
	});
});

describe("buildShareBundle", () => {
	test("builds redacted HTML and Markdown respecting --no-thinking and --no-tools", () => {
		const home = makeTempDir("nakata-share-home-");
		const cwd = makeTempDir("nakata-share-cwd-");
		try {
			const bundle = buildShareBundle(
				makeCtx(cwd),
				SAMPLE_MESSAGES,
				{ includeThinking: true, includeTools: true },
				home,
			);
			expect(bundle.meta.redactedCount).toBeGreaterThanOrEqual(5);
			expect(bundle.markdown).not.toContain("AIzaSy");
			expect(bundle.markdown).not.toContain("sk-proj-");
			expect(bundle.markdown).not.toContain("ghp_1234567890");
			expect(bundle.html).toContain("default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'");
			expect(bundle.html).toContain("<details class=\"fold fold-think\">");
			expect(bundle.html).toContain("<details class=\"fold fold-tool\">");
			// Nested ``` in tool result gets longer outer fence in Markdown
			expect(bundle.markdown).toContain("````text");

			const minimal = buildShareBundle(
				makeCtx(cwd),
				SAMPLE_MESSAGES,
				{ includeThinking: false, includeTools: false },
				home,
			);
			expect(minimal.html).not.toContain("fold-think");
			expect(minimal.html).not.toContain("fold-tool");
			expect(minimal.html).not.toContain("fold-result");
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("runShareCommand", () => {
	test("saves redacted local bundle, copies path/markdown, and updates /share list", async () => {
		const home = makeTempDir("nakata-share-cmd-home-");
		const cwd = makeTempDir("nakata-share-cmd-cwd-");
		const copied: string[] = [];
		try {
			const session = createSession(cwd, home);
			for (const m of SAMPLE_MESSAGES) appendMessage(session, m);
			const ctx = { ...makeCtx(cwd, session.id), sessionPath: session.path };

			const outDir = join(cwd, "custom-share");
			const res = await runShareCommand(
				["--local", "--out", "custom-share"],
				ctx,
				{
					home,
					readSessionFn: () => SAMPLE_MESSAGES,
					copyText: (t) => {
						copied.push(t);
						return true;
					},
				},
			);
			expect(res.isError).toBeFalsy();
			expect(res.content).toContain("redacted");
			const shortId = session.id.slice(0, 8);
			const htmlPath = join(outDir, `nakata-${shortId}.html`);
			const mdPath = join(outDir, `nakata-${shortId}.md`);
			expect(existsSync(htmlPath)).toBe(true);
			expect(existsSync(mdPath)).toBe(true);
			expect(readFileSync(mdPath, "utf8")).not.toContain("npm_1234567890");
			expect(copied[0]).toBe(htmlPath);

			const listRes = await runShareCommand(["list"], ctx, { home });
			expect(listRes.isError).toBeFalsy();
			expect(listRes.content).toContain("[local]");
			expect(listRes.content).toContain(htmlPath);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("publishes unlisted Gist when gh is available, falls back gracefully when not", async () => {
		const home = makeTempDir("nakata-share-gist-home-");
		const cwd = makeTempDir("nakata-share-gist-cwd-");
		const copied: string[] = [];
		const gistCalls: Array<{ isPublic: boolean }> = [];
		try {
			const ctx = makeCtx(cwd, "gisttest1234");
			const res = await runShareCommand([], ctx, {
				home,
				readSessionFn: () => SAMPLE_MESSAGES,
				copyText: (t) => {
					copied.push(t);
					return true;
				},
				publishGist: async (opts) => {
					gistCalls.push({ isPublic: opts.isPublic });
					return { ok: true, gistUrl: "https://gist.github.com/nakata-app/abc123def456" };
				},
			});
			expect(res.isError).toBeFalsy();
			expect(gistCalls).toEqual([{ isPublic: false }]);
			expect(res.content).toContain("Gist (unlisted): https://gist.github.com/nakata-app/abc123def456");
			expect(res.content).toContain("HTML viewer:    https://htmlpreview.github.io/?");
			expect(copied[0]).toBe("https://gist.github.com/nakata-app/abc123def456");

			const fallback = await runShareCommand(["--public"], ctx, {
				home,
				readSessionFn: () => SAMPLE_MESSAGES,
				copyText: () => true,
				publishGist: async (opts) => {
					gistCalls.push({ isPublic: opts.isPublic });
					return { ok: false, reason: "gh CLI not logged in" };
				},
			});
			expect(fallback.isError).toBeFalsy();
			expect(gistCalls[1]).toEqual({ isPublic: true });
			expect(fallback.content).toContain("Gist skipped:   gh CLI not logged in");
			expect(fallback.content).toContain("Local HTML:");
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("handles empty sessions and unknown flags cleanly", async () => {
		const cwd = makeTempDir("nakata-share-err-");
		try {
			const ctx = makeCtx(cwd);
			const badFlag = await runShareCommand(["--bogus"], ctx, {
				readSessionFn: () => SAMPLE_MESSAGES,
			});
			expect(badFlag.isError).toBe(true);
			expect(badFlag.content).toContain('Unknown option "--bogus"');

			const empty = await runShareCommand(["--local"], ctx, {
				readSessionFn: () => [],
			});
			expect(empty.isError).toBe(true);
			expect(empty.content).toContain("Nothing to share");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
