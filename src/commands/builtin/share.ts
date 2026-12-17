/**
 * /share — export a sanitized, standalone session bundle (.html + .md) and
 * optionally publish an unlisted (or --public) GitHub Gist via `gh`, copying
 * the resulting share URL or local file path to the clipboard.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { SECRET_MARK, redactSecrets } from "../../agent/secret-guard.ts";
import { runtimeHome } from "../../profile/runtime.ts";
import { loadSessionMeta } from "../../session/meta.ts";
import { readSession } from "../../session/store.ts";
import type { PersistedMessage } from "../../session/types.ts";
import { loadUsage } from "../../session/usage.ts";
import { copyToClipboard } from "../../tui2/clipboard.ts";
import { execFileNoThrow } from "../../utils/execFileNoThrow.ts";
import type { CommandContext, LocalCommand } from "../types.ts";

const MAX_TOOL_RESULT_CHARS = 16_000;
const MAX_TOOL_CALL_CHARS = 6_000;
const MAX_INDEX_ENTRIES = 50;

const EXTRA_SHARE_SECRET_PATTERNS: RegExp[] = [
	/\bnpm_[A-Za-z0-9]{20,}\b/g,
	/\bhf_[A-Za-z0-9]{20,}\b/g,
	/\bgsk_[A-Za-z0-9]{20,}\b/g,
	/\bxai-[A-Za-z0-9_-]{20,}\b/g,
	/\bpplx-[A-Za-z0-9]{20,}\b/g,
	/\br8_[A-Za-z0-9]{20,}\b/g,
	/\b([A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|_SECRET|_TOKEN))\s*=\s*(["']?)(?!\[redacted:)([^\s"']{10,})\2/g,
];

export interface ShareSanitizeResult {
	text: string;
	count: number;
}

/**
 * Redact known API keys, tokens, PEM blocks, and inline credential env
 * assignments before anything touches a shareable HTML/Markdown bundle or Gist.
 */
export function sanitizeForShare(input: string): ShareSanitizeResult {
	if (!input) return { text: input, count: 0 };
	const beforeMarks = countOccurrences(input, SECRET_MARK);
	let text = redactSecrets(input).text;
	for (let i = 0; i < EXTRA_SHARE_SECRET_PATTERNS.length; i++) {
		const re = EXTRA_SHARE_SECRET_PATTERNS[i]!;
		if (i === EXTRA_SHARE_SECRET_PATTERNS.length - 1) {
			text = text.replace(re, (_full, key: string, quote: string) => {
				return `${key}=${quote}${SECRET_MARK}${quote}`;
			});
		} else {
			text = text.replace(re, SECRET_MARK);
		}
	}
	const afterMarks = countOccurrences(text, SECRET_MARK);
	return { text, count: Math.max(0, afterMarks - beforeMarks) };
}

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let idx = 0;
	while ((idx = haystack.indexOf(needle, idx)) !== -1) {
		count++;
		idx += needle.length;
	}
	return count;
}

function htmlEscape(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function fenceFor(content: string): string {
	let maxRun = 0;
	let run = 0;
	for (const ch of content) {
		if (ch === "`") {
			run++;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	return "`".repeat(Math.max(3, maxRun + 1));
}

function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const omitted = text.length - limit;
	return `${text.slice(0, limit)}\n\n... [truncated ${omitted.toLocaleString("en-US")} chars]`;
}

function formatCompactCount(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function safeHref(raw: string): string | null {
	const trimmed = raw.trim();
	if (/^https?:\/\/[^\s<>"]+$/i.test(trimmed)) return trimmed;
	return null;
}

/**
 * Convert inline Markdown (`code`, **bold**, *italic*, [label](url)) to HTML
 * after strictly escaping raw HTML characters so untrusted session text
 * cannot inject markup or script attributes.
 */
function renderInlineMarkdown(line: string): string {
	const tokens: string[] = [];
	const pushToken = (html: string): string => {
		const id = `\x00TOK${tokens.length}\x00`;
		tokens.push(html);
		return id;
	};

	let work = line.replace(/`([^`\n]+)`/g, (_m, code: string) =>
		pushToken(`<code>${htmlEscape(code)}</code>`),
	);
	work = work.replace(
		/\[([^\]\n]+)\]\(([^)\s]+)\)/g,
		(_m, label: string, url: string) => {
			const safe = safeHref(url);
			if (!safe) return `${label} (${url})`;
			return pushToken(
				`<a href="${htmlEscape(safe)}" target="_blank" rel="noopener noreferrer">${htmlEscape(label)}</a>`,
			);
		},
	);

	let escaped = htmlEscape(work);
	escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
	escaped = escaped.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
	return escaped.replace(/\x00TOK(\d+)\x00/g, (_m, i: string) => tokens[Number(i)] ?? "");
}

/**
 * Line-based Markdown-to-HTML renderer with strict escaping and zero JS.
 * Supports fenced code blocks, headings, blockquotes, lists, and paragraphs.
 */
export function renderMarkdownToSafeHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i]!;
		const fenceMatch = line.match(/^(`{3,})(.*)$/);
		if (fenceMatch) {
			const fence = fenceMatch[1]!;
			const lang = fenceMatch[2]!.trim();
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !lines[i]!.startsWith(fence)) {
				codeLines.push(lines[i]!);
				i++;
			}
			if (i < lines.length) i++;
			const langLabel = lang
				? `<div class="code-lang">${htmlEscape(lang)}</div>`
				: "";
			out.push(
				`<div class="code-wrap">${langLabel}<pre><code>${htmlEscape(codeLines.join("\n"))}</code></pre></div>`,
			);
			continue;
		}

		if (!line.trim()) {
			i++;
			continue;
		}

		const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
		if (headingMatch) {
			const level = headingMatch[1]!.length;
			out.push(`<h${level}>${renderInlineMarkdown(headingMatch[2]!)}</h${level}>`);
			i++;
			continue;
		}

		if (/^---+$/.test(line.trim())) {
			out.push("<hr>");
			i++;
			continue;
		}

		if (line.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && lines[i]!.startsWith(">")) {
				quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
				i++;
			}
			out.push(
				`<blockquote>${quoteLines.map((l) => renderInlineMarkdown(l)).join("<br>")}</blockquote>`,
			);
			continue;
		}

		if (/^\s*[-*]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
				items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*[-*]\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}

		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
				items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}

		const paraLines: string[] = [];
		while (
			i < lines.length &&
			lines[i]!.trim() !== "" &&
			!/^(`{3,}|#{1,4}\s|>\s?|\s*[-*]\s+|\s*\d+\.\s+|---+$)/.test(lines[i]!)
		) {
			paraLines.push(renderInlineMarkdown(lines[i]!));
			i++;
		}
		if (paraLines.length > 0) {
			out.push(`<p>${paraLines.join("<br>")}</p>`);
		}
	}

	return out.join("\n");
}

export interface ShareMetadata {
	sessionId: string;
	shortId: string;
	title: string;
	model: string;
	createdAt: string;
	repo?: string;
	branch?: string;
	turns: number;
	totalTokens: number;
	costUsd: number;
	redactedCount: number;
}

export interface ShareOptions {
	includeThinking: boolean;
	includeTools: boolean;
}

export interface ShareBundle {
	meta: ShareMetadata;
	markdown: string;
	html: string;
	slug: string;
}

interface SanitizedMessage {
	type: PersistedMessage["type"];
	timestamp: string;
	content: string;
	thinking?: string;
	toolName?: string;
	isError?: boolean;
	toolCalls: { id: string; name: string; inputJson: string }[];
}

function normalizeGitRepo(rawRemote: string): string | undefined {
	const cleaned = rawRemote.trim().replace(/^https?:\/\/[^@/]+@/i, "https://");
	const ssh = cleaned.match(/^git@[^:]+:(.+?)(?:\.git)?$/i);
	if (ssh?.[1]) return ssh[1];
	const https = cleaned.match(/^https?:\/\/[^/]+\/(.+?)(?:\.git)?$/i);
	if (https?.[1]) return https[1];
	return undefined;
}

function probeGitInfo(cwd: string): { repo?: string; branch?: string } {
	try {
		const branchRes = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 1000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const branch = branchRes.status === 0 ? branchRes.stdout.trim() : "";
		if (!branch || branch === "HEAD") return {};
		const remoteRes = spawnSync("git", ["config", "--get", "remote.origin.url"], {
			cwd,
			encoding: "utf8",
			timeout: 1000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const repo =
			remoteRes.status === 0 ? normalizeGitRepo(remoteRes.stdout) : undefined;
		return {
			branch,
			...(repo ? { repo } : {}),
		};
	} catch {
		return {};
	}
}

function deriveTitle(
	metaTitle: string | undefined,
	messages: SanitizedMessage[],
	shortId: string,
): string {
	if (metaTitle?.trim()) return metaTitle.trim();
	const firstUser = messages.find((m) => m.type === "user" && m.content.trim());
	if (!firstUser) return `Session ${shortId}`;
	const single = firstUser.content.replace(/\s+/g, " ").trim();
	return single.length > 72 ? `${single.slice(0, 69)}...` : single;
}

function sanitizeMessages(
	messages: PersistedMessage[],
	opts: ShareOptions,
): { sanitized: SanitizedMessage[]; redactedCount: number } {
	let redactedCount = 0;
	const scrub = (s: string): string => {
		const res = sanitizeForShare(s);
		redactedCount += res.count;
		return res.text;
	};

	const sanitized: SanitizedMessage[] = [];
	for (const m of messages) {
		if (!opts.includeTools && m.type === "tool_result") continue;
		if (m.type === "assistant") {
			const toolCalls = opts.includeTools
				? (m.toolCalls ?? []).map((tc) => ({
						id: tc.id,
						name: tc.name,
						inputJson: truncateText(
							scrub(JSON.stringify(tc.input ?? {}, null, 2)),
							MAX_TOOL_CALL_CHARS,
						),
					}))
				: [];
			const thinking =
				opts.includeThinking && m.thinking ? scrub(m.thinking) : undefined;
			const content = scrub(m.content ?? "");
			if (!content && !thinking && toolCalls.length === 0) continue;
			sanitized.push({
				type: "assistant",
				timestamp: m.timestamp,
				content,
				...(thinking ? { thinking } : {}),
				toolCalls,
			});
		} else if (m.type === "tool_result") {
			sanitized.push({
				type: "tool_result",
				timestamp: m.timestamp,
				content: truncateText(scrub(m.content ?? ""), MAX_TOOL_RESULT_CHARS),
				toolName: m.toolName,
				isError: m.isError,
				toolCalls: [],
			});
		} else {
			const content = scrub(m.content ?? "");
			if (!content) continue;
			sanitized.push({
				type: m.type,
				timestamp: m.timestamp,
				content,
				toolCalls: [],
			});
		}
	}
	return { sanitized, redactedCount };
}

/**
 * Build a sanitized, self-contained Markdown + HTML share bundle for a session.
 */
export function buildShareBundle(
	ctx: Pick<CommandContext, "cwd" | "sessionId" | "model">,
	messages: PersistedMessage[],
	opts: ShareOptions,
	home = runtimeHome(),
): ShareBundle {
	const shortId = ctx.sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "session";
	const sessionMeta = loadSessionMeta(ctx.cwd, ctx.sessionId, home);
	const usage = loadUsage(ctx.cwd, ctx.sessionId, home);
	const git = probeGitInfo(ctx.cwd);
	const { sanitized, redactedCount } = sanitizeMessages(messages, opts);
	const title = deriveTitle(
		sessionMeta.title ? sanitizeForShare(sessionMeta.title).text : undefined,
		sanitized,
		shortId,
	);
	const createdAtMs = sessionMeta.createdAt ?? (messages[0] ? Date.parse(messages[0].timestamp) : Date.now());
	const createdAt = Number.isFinite(createdAtMs)
		? new Date(createdAtMs).toISOString().slice(0, 16).replace("T", " ") + " UTC"
		: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";

	const totalTokens = usage.input + usage.output;
	const userTurns =
		usage.turns > 0
			? usage.turns
			: sanitized.filter((m) => m.type === "user").length;

	const meta: ShareMetadata = {
		sessionId: ctx.sessionId,
		shortId,
		title,
		model: ctx.model || "unknown",
		createdAt,
		...(git.repo ? { repo: git.repo } : {}),
		...(git.branch ? { branch: git.branch } : {}),
		turns: userTurns,
		totalTokens,
		costUsd: usage.costUsd,
		redactedCount,
	};

	const md = buildShareMarkdown(meta, sanitized);
	const html = buildShareHtml(meta, sanitized);
	const slug = `nakata-${shortId}`;

	return { meta, markdown: md, html, slug };
}

function buildShareMarkdown(meta: ShareMetadata, messages: SanitizedMessage[]): string {
	const pills = [
		`Model: \`${meta.model}\``,
		`Turns: ${meta.turns}`,
		...(meta.totalTokens > 0 ? [`Tokens: ${formatCompactCount(meta.totalTokens)}`] : []),
		...(meta.costUsd > 0 ? [`Cost: $${meta.costUsd.toFixed(4)}`] : []),
		...(meta.repo ? [`Repo: \`${meta.repo}\`${meta.branch ? ` (${meta.branch})` : ""}`] : meta.branch ? [`Branch: \`${meta.branch}\``] : []),
		`Date: ${meta.createdAt}`,
	];

	const lines: string[] = [
		`# ${meta.title}`,
		"",
		`> ${pills.join(" · ")}`,
		"",
		"---",
		"",
	];

	for (const m of messages) {
		if (m.type === "user") {
			lines.push("### You", "", m.content, "");
		} else if (m.type === "assistant") {
			lines.push("### Nakata", "");
			if (m.thinking) {
				const f = fenceFor(m.thinking);
				lines.push(
					"<details>",
					"<summary>Thinking</summary>",
					"",
					`${f}text`,
					m.thinking,
					f,
					"",
					"</details>",
					"",
				);
			}
			if (m.content) lines.push(m.content, "");
			for (const tc of m.toolCalls) {
				const f = fenceFor(tc.inputJson);
				lines.push(
					"<details>",
					`<summary>Tool call: <code>${htmlEscape(tc.name)}</code></summary>`,
					"",
					`${f}json`,
					tc.inputJson,
					f,
					"",
					"</details>",
					"",
				);
			}
		} else if (m.type === "tool_result") {
			const f = fenceFor(m.content);
			const status = m.isError ? "error" : "ok";
			lines.push(
				"<details>",
				`<summary>Tool result: <code>${htmlEscape(m.toolName ?? "tool")}</code> (${status})</summary>`,
				"",
				`${f}text`,
				m.content,
				f,
				"",
				"</details>",
				"",
			);
		} else if (m.type === "system") {
			lines.push(`> **System:** ${m.content.replace(/\n/g, "\n> ")}`, "");
		}
	}

	lines.push(
		"---",
		"",
		"Shared with [Nakata CLI](https://github.com/nakata-app/nakata) · Install: `npm i -g nakata-cli`",
		"",
	);
	return lines.join("\n");
}

function buildShareHtml(meta: ShareMetadata, messages: SanitizedMessage[]): string {
	const badges: string[] = [
		`<span class="pill">${htmlEscape(meta.model)}</span>`,
		`<span class="pill">${meta.turns} turn${meta.turns === 1 ? "" : "s"}</span>`,
	];
	if (meta.totalTokens > 0) {
		badges.push(`<span class="pill">${htmlEscape(formatCompactCount(meta.totalTokens))} tokens</span>`);
	}
	if (meta.costUsd > 0) {
		badges.push(`<span class="pill">$${meta.costUsd.toFixed(4)}</span>`);
	}
	if (meta.repo || meta.branch) {
		const gitText = meta.repo
			? `${meta.repo}${meta.branch ? ` · ${meta.branch}` : ""}`
			: meta.branch!;
		badges.push(`<span class="pill">${htmlEscape(gitText)}</span>`);
	}
	badges.push(`<span class="pill muted">${htmlEscape(meta.createdAt)}</span>`);

	const cards: string[] = [];
	for (const m of messages) {
		if (m.type === "user") {
			cards.push(
				`<article class="msg msg-user">
  <div class="msg-head"><span class="role role-user">You</span><span class="ts">${htmlEscape(m.timestamp.slice(11, 19) || m.timestamp)}</span></div>
  <div class="msg-body">${renderMarkdownToSafeHtml(m.content)}</div>
</article>`,
			);
		} else if (m.type === "assistant") {
			const parts: string[] = [];
			if (m.thinking) {
				parts.push(
					`<details class="fold fold-think"><summary>Thinking (${m.thinking.length.toLocaleString("en-US")} chars)</summary><pre><code>${htmlEscape(m.thinking)}</code></pre></details>`,
				);
			}
			if (m.content) {
				parts.push(`<div class="msg-body">${renderMarkdownToSafeHtml(m.content)}</div>`);
			}
			for (const tc of m.toolCalls) {
				parts.push(
					`<details class="fold fold-tool"><summary><span class="badge-tool">${htmlEscape(tc.name)}</span> tool call</summary><pre><code>${htmlEscape(tc.inputJson)}</code></pre></details>`,
				);
			}
			cards.push(
				`<article class="msg msg-assistant">
  <div class="msg-head"><span class="role role-assistant">Nakata</span><span class="ts">${htmlEscape(m.timestamp.slice(11, 19) || m.timestamp)}</span></div>
  ${parts.join("\n  ")}
</article>`,
			);
		} else if (m.type === "tool_result") {
			const cls = m.isError ? "badge-err" : "badge-ok";
			const label = m.isError ? "error" : "ok";
			cards.push(
				`<details class="fold fold-result">
  <summary><span class="badge-tool">${htmlEscape(m.toolName ?? "tool")}</span> <span class="${cls}">${label}</span></summary>
  <pre><code>${htmlEscape(m.content)}</code></pre>
</details>`,
			);
		} else if (m.type === "system") {
			cards.push(
				`<div class="msg-system">${renderMarkdownToSafeHtml(m.content)}</div>`,
			);
		}
	}

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'">
<title>${htmlEscape(meta.title)} · Nakata</title>
<style>
  :root {
    --bg: #0b0d11;
    --surface: #12161d;
    --surface-2: #181d26;
    --border: #242b36;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #f59e0b;
    --emerald: #34d399;
    --danger: #f87171;
    --code-bg: #0d1117;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    line-height: 1.6;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 900px; margin: 0 auto; padding: 28px 20px 64px; }
  header.hero {
    background: linear-gradient(135deg, #141923 0%, #10141c 100%);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 24px;
  }
  .brand-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
  .brand { font-weight: 700; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); text-decoration: none; }
  .cta { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 4px 10px; }
  h1.title { margin: 0 0 12px; font-size: 20px; font-weight: 600; color: #fff; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; }
  .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); }
  .pill.muted { color: var(--muted); }
  .timeline { display: flex; flex-direction: column; gap: 14px; }
  .msg { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 20px; }
  .msg-user { border-left: 3px solid var(--accent); background: #141820; }
  .msg-assistant { border-left: 3px solid var(--emerald); }
  .msg-system { font-size: 13px; color: var(--muted); border: 1px dashed var(--border); border-radius: 10px; padding: 10px 14px; }
  .msg-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12px; }
  .role { font-weight: 600; letter-spacing: 0.02em; }
  .role-user { color: var(--accent); }
  .role-assistant { color: var(--emerald); }
  .ts { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .msg-body p { margin: 0 0 10px; }
  .msg-body p:last-child { margin-bottom: 0; }
  .msg-body h1, .msg-body h2, .msg-body h3, .msg-body h4 { margin: 14px 0 8px; color: #fff; }
  .msg-body ul, .msg-body ol { margin: 6px 0 10px 20px; padding: 0; }
  .msg-body blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid var(--border); color: var(--muted); }
  .msg-body a { color: #60a5fa; text-decoration: none; }
  .msg-body a:hover { text-decoration: underline; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; background: var(--code-bg); padding: 2px 6px; border-radius: 5px; border: 1px solid #1f2631; }
  .code-wrap { margin: 10px 0; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; background: var(--code-bg); }
  .code-lang { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--muted); padding: 4px 12px; border-bottom: 1px solid var(--border); background: #131820; }
  pre { margin: 0; padding: 12px 14px; overflow-x: auto; font-size: 12.5px; line-height: 1.5; background: var(--code-bg); }
  pre code { background: none; border: none; padding: 0; font-size: inherit; }
  details.fold { margin-top: 8px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-2); overflow: hidden; }
  details.fold > summary { cursor: pointer; padding: 7px 12px; font-size: 12.5px; color: var(--muted); user-select: none; }
  details.fold > summary:hover { color: var(--text); }
  details.fold[open] > summary { border-bottom: 1px solid var(--border); }
  .badge-tool { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); font-weight: 600; }
  .badge-ok { color: var(--emerald); font-size: 11px; text-transform: uppercase; margin-left: 6px; }
  .badge-err { color: var(--danger); font-size: 11px; text-transform: uppercase; margin-left: 6px; }
  footer.foot { margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--muted); }
  footer.foot a { color: var(--accent); text-decoration: none; }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div class="brand-row">
      <a class="brand" href="https://github.com/nakata-app/nakata" target="_blank" rel="noopener noreferrer">Nakata CLI · Shared Session</a>
      <span class="cta">npm i -g nakata-cli</span>
    </div>
    <h1 class="title">${htmlEscape(meta.title)}</h1>
    <div class="pills">${badges.join("")}</div>
  </header>
  <main class="timeline">
    ${cards.join("\n    ")}
  </main>
  <footer class="foot">
    <span>Redacted &amp; rendered locally by Nakata (${htmlEscape(meta.shortId)})</span>
    <span><a href="https://github.com/nakata-app/nakata" target="_blank" rel="noopener noreferrer">github.com/nakata-app/nakata</a></span>
  </footer>
</div>
</body>
</html>
`;
}

export interface ShareRecord {
	id: string;
	sessionId: string;
	title: string;
	createdAt: string;
	htmlPath: string;
	mdPath: string;
	gistUrl?: string;
	previewUrl?: string;
	isPublic?: boolean;
}

export function sharesDir(home = runtimeHome()): string {
	return join(home, ".nakata", "shares");
}

function loadShareIndex(home = runtimeHome()): ShareRecord[] {
	const indexPath = join(sharesDir(home), "index.json");
	if (!existsSync(indexPath)) return [];
	try {
		const raw = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
		return Array.isArray(raw) ? (raw as ShareRecord[]) : [];
	} catch {
		return [];
	}
}

function appendShareIndex(record: ShareRecord, home = runtimeHome()): void {
	const dir = sharesDir(home);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const existing = loadShareIndex(home).filter((r) => r.id !== record.id);
	const next = [record, ...existing].slice(0, MAX_INDEX_ENTRIES);
	writeFileSync(join(dir, "index.json"), `${JSON.stringify(next, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
}

function parseGistUrl(stdout: string): string | null {
	const match = stdout.match(/https:\/\/gist\.github\.com\/[^\s]+/);
	return match ? match[0] : null;
}

function buildPreviewUrl(gistUrl: string, htmlFileName: string): string | undefined {
	const m = gistUrl.match(/^https:\/\/gist\.github\.com\/([^/]+)\/([A-Za-z0-9]+)$/);
	if (!m) return undefined;
	const [, owner, gistId] = m;
	return `https://htmlpreview.github.io/?https://gist.githubusercontent.com/${owner}/${gistId}/raw/${encodeURIComponent(htmlFileName)}`;
}

async function defaultPublishGist(opts: {
	mdPath: string;
	htmlPath: string;
	description: string;
	isPublic: boolean;
}): Promise<{ ok: boolean; gistUrl?: string; reason?: string }> {
	const auth = await execFileNoThrow("gh", ["auth", "status"], { timeout: 4000 });
	if (auth.code !== 0) {
		return {
			ok: false,
			reason: auth.error?.includes("ENOENT")
				? "gh CLI not installed"
				: "gh CLI not logged in (run `gh auth login`)",
		};
	}

	const args = ["gist", "create", opts.mdPath, opts.htmlPath, "--desc", opts.description];
	if (opts.isPublic) args.push("--public");
	const res = await execFileNoThrow("gh", args, { timeout: 20_000 });
	if (res.code !== 0) {
		return {
			ok: false,
			reason: res.stderr.trim() || res.error || `gh gist create exited ${res.code}`,
		};
	}
	const gistUrl = parseGistUrl(res.stdout);
	if (!gistUrl) {
		return { ok: false, reason: "gh gist create did not return a gist URL" };
	}
	return { ok: true, gistUrl };
}

function defaultOpenTarget(target: string): boolean {
	const plat = platform();
	const cmd = plat === "darwin" ? "open" : plat === "win32" ? "cmd" : "xdg-open";
	const args = plat === "win32" ? ["/d", "/c", "start", "", target] : [target];
	const res = spawnSync(cmd, args, {
		stdio: "ignore",
		timeout: 5000,
		shell: plat === "win32",
	});
	return !res.error && res.status === 0;
}

export interface ShareDeps {
	home?: string;
	copyText?: (text: string) => boolean;
	publishGist?: typeof defaultPublishGist;
	openTarget?: (target: string) => boolean;
	readSessionFn?: typeof readSession;
}

const USAGE =
	"Usage: /share [--local] [--public] [--open] [--md] [--no-thinking] [--no-tools] [--out <dir>] | /share list";

export async function runShareCommand(
	args: string[],
	ctx: CommandContext,
	deps: ShareDeps = {},
): Promise<{ content: string; isError?: boolean }> {
	const home = deps.home ?? runtimeHome();
	const cleanArgs = args.map((a) => a.trim()).filter(Boolean);

	if (cleanArgs[0] === "help" || cleanArgs.includes("--help") || cleanArgs.includes("-h")) {
		return {
			content: [
				USAGE,
				"  default         Save redacted .html + .md and publish an unlisted GitHub Gist if `gh` is logged in",
				"  --local         Save locally only (no network / GitHub upload)",
				"  --public        Create a public GitHub Gist instead of an unlisted secret gist",
				"  --open          Open the shared URL (or local HTML) in your browser",
				"  --md            Copy Markdown transcript to clipboard instead of link/path",
				"  --no-thinking   Omit model thinking blocks",
				"  --no-tools      Omit tool calls and tool outputs",
				"  --out <dir>     Write share files to a custom directory",
				"  list            List recently created shares",
			].join("\n"),
		};
	}

	if (cleanArgs[0] === "list") {
		const records = loadShareIndex(home);
		if (records.length === 0) {
			return { content: "No shares recorded yet. Run /share in a session to create one." };
		}
		const lines = ["Recent Nakata shares:"];
		for (const r of records.slice(0, 15)) {
			const target = r.gistUrl ?? r.htmlPath;
			const vis = r.gistUrl ? (r.isPublic ? "[public]" : "[unlisted]") : "[local]";
			lines.push(`  ${r.id}  ${vis}  ${r.title}`);
			lines.push(`    ${target}`);
		}
		return { content: lines.join("\n") };
	}

	let localOnly = false;
	let isPublic = false;
	let openInBrowser = false;
	let copyMarkdown = false;
	let includeThinking = true;
	let includeTools = true;
	let outDir: string | null = null;

	for (let i = 0; i < cleanArgs.length; i++) {
		const a = cleanArgs[i]!;
		if (a === "--local" || a === "local") {
			localOnly = true;
		} else if (a === "--public" || a === "public") {
			isPublic = true;
		} else if (a === "--open" || a === "open") {
			openInBrowser = true;
		} else if (a === "--md" || a === "md") {
			copyMarkdown = true;
		} else if (a === "--no-thinking") {
			includeThinking = false;
		} else if (a === "--no-tools") {
			includeTools = false;
		} else if (a === "--out" || a === "-o") {
			const next = cleanArgs[++i];
			if (!next) {
				return { content: `Missing directory for ${a}.\n${USAGE}`, isError: true };
			}
			outDir = isAbsolute(next) ? next : resolve(ctx.cwd, next);
		} else {
			return { content: `Unknown option "${a}".\n${USAGE}`, isError: true };
		}
	}

	const readFn = deps.readSessionFn ?? readSession;
	const messages = readFn(ctx.sessionId, ctx.cwd);
	if (messages.length === 0) {
		return {
			content: `Nothing to share: session ${ctx.sessionId} has no messages yet.`,
			isError: true,
		};
	}

	ctx.onProgress?.("Redacting secrets and building share bundle…");
	const bundle = buildShareBundle(ctx, messages, { includeThinking, includeTools }, home);

	const shareId = randomUUID().slice(0, 8);
	const targetDir = outDir ?? join(sharesDir(home), shareId);
	mkdirSync(targetDir, { recursive: true, mode: 0o700 });

	const mdFileName = `${bundle.slug}.md`;
	const htmlFileName = `${bundle.slug}.html`;
	const mdPath = join(targetDir, mdFileName);
	const htmlPath = join(targetDir, htmlFileName);
	writeFileSync(mdPath, bundle.markdown, { encoding: "utf8", mode: 0o600 });
	writeFileSync(htmlPath, bundle.html, { encoding: "utf8", mode: 0o600 });

	let gistUrl: string | undefined;
	let previewUrl: string | undefined;
	let gistSkipReason: string | undefined;

	if (!localOnly) {
		ctx.onProgress?.(
			isPublic ? "Publishing public GitHub Gist…" : "Publishing unlisted GitHub Gist…",
		);
		const publishFn = deps.publishGist ?? defaultPublishGist;
		const pub = await publishFn({
			mdPath,
			htmlPath,
			description: `Nakata session: ${bundle.meta.title}`,
			isPublic,
		});
		if (pub.ok && pub.gistUrl) {
			gistUrl = pub.gistUrl;
			previewUrl = buildPreviewUrl(gistUrl, htmlFileName);
		} else {
			gistSkipReason = pub.reason;
		}
	}

	const record: ShareRecord = {
		id: shareId,
		sessionId: ctx.sessionId,
		title: bundle.meta.title,
		createdAt: new Date().toISOString(),
		htmlPath,
		mdPath,
		...(gistUrl ? { gistUrl, isPublic } : {}),
		...(previewUrl ? { previewUrl } : {}),
	};
	appendShareIndex(record, home);

	const copyTarget = copyMarkdown ? bundle.markdown : (gistUrl ?? htmlPath);
	const copied = (deps.copyText ?? copyToClipboard)(copyTarget);

	const openTarget = gistUrl ?? htmlPath;
	const opened = openInBrowser ? (deps.openTarget ?? defaultOpenTarget)(openTarget) : false;

	const lines: string[] = [
		`Shared session "${bundle.meta.title}" (${messages.length} message${messages.length === 1 ? "" : "s"})`,
	];
	if (bundle.meta.redactedCount > 0) {
		lines.push(
			`  Security:  redacted ${bundle.meta.redactedCount} credential${bundle.meta.redactedCount === 1 ? "" : "s"} before export`,
		);
	}
	if (gistUrl) {
		lines.push(`  Gist (${isPublic ? "public" : "unlisted"}): ${gistUrl}`);
		if (previewUrl) lines.push(`  HTML viewer:    ${previewUrl}`);
	} else if (gistSkipReason) {
		lines.push(`  Gist skipped:   ${gistSkipReason}`);
	}
	lines.push(`  Local HTML:     ${htmlPath}`);
	lines.push(`  Local Markdown: ${mdPath}`);
	if (copied) {
		const what = copyMarkdown
			? "Markdown transcript"
			: gistUrl
				? "Gist URL"
				: `${basename(htmlPath)} path`;
		lines.push(`  Clipboard:      copied ${what}`);
	}
	if (openInBrowser) {
		lines.push(`  Browser:        ${opened ? `opened ${openTarget}` : "could not launch browser"}`);
	}

	return { content: lines.join("\n") };
}

export const shareCommand: LocalCommand = {
	type: "local",
	name: "share",
	description:
		"Create a sanitized shareable HTML/Markdown bundle and unlisted GitHub Gist. Usage: /share [--local] [--public] [--open] [--md] [--no-thinking] [--no-tools] [list]",
	async execute(input, ctx) {
		return runShareCommand(input.args, ctx);
	},
};
