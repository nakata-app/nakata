#!/usr/bin/env bun
// Unit smoke for open-url's command-injection guard. openUrl opens a URL from
// (untrusted) chat hyperlink text; on Windows it runs through `cmd /c start`,
// which re-parses args, so a URL like "https://x & calc" could chain commands.
// isOpenableUrl gates the scheme + dangerous chars; winEscapeUrl caret-escapes
// cmd metacharacters. These are the security-relevant invariants.

import { isOpenableUrl, winEscapeUrl } from "../src/utils/open-url.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// ── scheme allowlist ─────────────────────────────────────────────────────────
check("https is openable", isOpenableUrl("https://ok.com"));
check("http is openable", isOpenableUrl("http://ok.com"));
check("file is openable", isOpenableUrl("file:/tmp/x.html"));
check("vscode scheme is openable", isOpenableUrl("vscode://file/x"));
check("javascript: scheme is refused", !isOpenableUrl("javascript:alert(1)"));
check("data: scheme is refused", !isOpenableUrl("data:text/html,<script>"));
check("bare path is refused", !isOpenableUrl("/etc/passwd"));
check("empty / non-string is refused", !isOpenableUrl("") && !isOpenableUrl(undefined) && !isOpenableUrl(42 as unknown));

// ── dangerous characters that must NEVER reach a launcher ────────────────────
check("space is refused (arg break)", !isOpenableUrl("https://x & calc"));
check("tab is refused", !isOpenableUrl("https://x\tcalc"));
check("newline is refused", !isOpenableUrl("https://x\ncalc"));
check("double quote is refused", !isOpenableUrl('https://x"calc'));
check("single quote is refused", !isOpenableUrl("https://x'calc"));
check("backtick is refused", !isOpenableUrl("https://x`whoami`"));
check("NUL byte is refused", !isOpenableUrl("https://x\x00calc"));
check("DEL byte is refused", !isOpenableUrl("https://x\x7fcalc"));

// ── legitimate URLs that must still open ─────────────────────────────────────
check("query string with & is openable (not blocked)", isOpenableUrl("https://a.com/p?q=1&r=2"));
check("url with parens is openable (Wikipedia style)", isOpenableUrl("https://en.wikipedia.org/wiki/Foo_(bar)"));
check("windows file path is openable", isOpenableUrl("file:C:\\Users\\me\\x.html"));
check("url with fragment/query is openable", isOpenableUrl("https://a.com/x?y=z#frag"));

// ── winEscapeUrl neutralizes cmd metacharacters ──────────────────────────────
check("ampersand is caret-escaped", winEscapeUrl("https://a.com/p?q=1&r=2") === "https://a.com/p?q=1^&r=2");
check("pipe is caret-escaped", winEscapeUrl("https://x|calc") === "https://x^|calc");
check("redirection is caret-escaped", winEscapeUrl("https://x>y<z") === "https://x^>y^<z");
check("parens are caret-escaped", winEscapeUrl("a(b)c") === "a^(b^)c");
check("caret itself is escaped", winEscapeUrl("a^b") === "a^^b");
check("a clean url is unchanged by winEscapeUrl", winEscapeUrl("https://ok.com/path") === "https://ok.com/path");

console.error(`\nsmoke-open-url: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
