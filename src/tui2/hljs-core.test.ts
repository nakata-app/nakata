import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import hljs from "./hljs-core.ts";
import { highlightToLines, supportsLanguage } from "./syntax-highlight.ts";

describe("hljs-core curated language bundle", () => {
	test("supports all primary coding, shell, config, and markup languages and aliases", () => {
		for (const lang of [
			"ts",
			"typescript",
			"js",
			"javascript",
			"py",
			"python",
			"rs",
			"rust",
			"go",
			"sh",
			"bash",
			"zsh",
			"json",
			"yml",
			"yaml",
			"toml",
			"ini",
			"md",
			"markdown",
			"html",
			"xml",
			"css",
			"scss",
			"sql",
			"c",
			"cpp",
			"swift",
			"java",
			"kotlin",
			"ruby",
			"php",
			"dockerfile",
			"makefile",
			"diff",
			"plaintext",
		]) {
			expect(supportsLanguage(lang)).toBe(true);
		}
	});

	test("excludes giant obscure grammars like mathematica and isbl", () => {
		expect(hljs.getLanguage("mathematica")).toBeUndefined();
		expect(hljs.getLanguage("isbl")).toBeUndefined();
	});

	test("registers all 53 curated languages lazily on first API call", () => {
		expect(hljs.listLanguages().length).toBe(53);
	});

	test("highlights TypeScript code cleanly without throwing", () => {
		const lines = highlightToLines("export const x: number = 42;", "typescript", {
			keyword: (t) => `[kw:${t}]`,
			number: (t) => `[num:${t}]`,
		});
		expect(lines.join("\n")).toContain("[kw:export]");
		expect(lines.join("\n")).toContain("[num:42]");
	});

	test("defers loading highlight.js core and grammars until first API call", () => {
		const target = join(import.meta.dir, "hljs-core.ts");
		const proc = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
					const hljs = (await import(${JSON.stringify(target)})).default;
					const before = Object.keys(require.cache).some((k) => k.includes("highlight.js"));
					const count = hljs.listLanguages().length;
					const after = Object.keys(require.cache).some((k) => k.includes("highlight.js"));
					console.log(JSON.stringify({ before, count, after }));
				`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(proc.exitCode).toBe(0);
		const parsed = JSON.parse(proc.stdout.toString().trim()) as {
			before: boolean;
			count: number;
			after: boolean;
		};
		expect(parsed.before).toBe(false);
		expect(parsed.count).toBe(53);
		expect(parsed.after).toBe(true);
	});
});
