// /artifacts — list, show, open, render, share long outputs extracted from the chat.

import { spawnSync } from "node:child_process";
import { platform } from "node:os";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { LocalCommand } from "../types.ts";
import {
	artifactsDir,
	listArtifacts,
	loadArtifactMeta,
	readArtifactBody,
} from "../../artifacts/store.ts";

const RENDER_DIR = join(homedir(), "Desktop", "svelka_artifacts");

function ensureRenderDir(): string {
	if (!existsSync(RENDER_DIR)) {
		mkdirSync(RENDER_DIR, { recursive: true });
	}
	return RENDER_DIR;
}

function openPath(path: string, preferEditor = false): { ok: boolean; detail: string } {
	const plat = platform();
	const editor = preferEditor ? (process.env.VISUAL || process.env.EDITOR) : undefined;
	// An editor value is an executable path, not a shell command. Never pass
	// user-controlled file names through a shell or report failed exits as success.
	if (editor) {
		const r = spawnSync(editor, [path], { stdio: "ignore", timeout: 5000, shell: false });
		if (!r.error && r.status === 0) return { ok: true, detail: `opened in ${editor}` };
	}
	const cmd = plat === "darwin" ? "open" : plat === "win32" ? "cmd" : "xdg-open";
	const args = plat === "win32" ? ["/d", "/c", "start", "", path] : [path];
	const r = spawnSync(cmd, args, { stdio: "ignore", timeout: 5000, shell: plat === "win32" });
	if (r.error || r.status !== 0) {
		return { ok: false, detail: r.error?.message ?? `${cmd} exited with status ${r.status ?? "unknown"}` };
	}
	return { ok: true, detail: `opened with ${cmd}` };
}

/**
 * Wrap a code body in a standalone HTML document. React/JSX/TSX gets Babel
 * standalone so it renders without a build step.
 * HTML and SVG pass through with a CSP that blocks external requests.
 */
export function wrapForBrowser(body: string, language: string): string {
	const lang = language.toLowerCase().trim();
	const isReact = ["jsx", "tsx", "react"].includes(lang);
	const isHtml = ["html", "htm"].includes(lang);
	const isSvg = lang === "svg";

	if (isHtml) {
		// HTML artifacts are untrusted. Apply CSP to full documents as well as
		// fragments; never silently allow network access from a local preview.
		const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'">`;
		if (/<html[\s>]/i.test(body)) {
			return /<head[\s>]/i.test(body)
				? body.replace(/<head([^>]*)>/i, `<head$1>${csp}`)
				: body.replace(/<html([^>]*)>/i, `<html$1><head>${csp}</head>`);
		}
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nakata Artifact</title>
${csp}
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; }
</style>
</head>
<body>
${body}
</body>
</html>`;
	}

	if (isSvg) {
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nakata Artifact</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'">
</head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh">
${body}
</body>
</html>`;
	}

	if (isReact) {
		// Strip import/export lines (browser can't resolve them); Babel transforms JSX.
		const stripped = body
			.replace(/^\s*import\s+.*$/gm, "")
			.replace(/^\s*export\s+default\s+/gm, "const __default = ")
			.replace(/^\s*export\s+/gm, "");
		// Try to find a component to render: default export, or last component const.
		const renderTarget = /const\s+__default\s*=/.test(stripped)
			? "__default"
			: /const\s+(\w+)\s*=\s*\(\s*\)/.test(stripped) ||
				  /function\s+(\w+)\s*\(\s*\)/.test(stripped)
				? (stripped
						.match(/const\s+(\w+)\s*=\s*\(/g)
						?.pop()
						?.match(/(\w+)/)?.[1] ??
					stripped
						.match(/function\s+(\w+)\s*\(/g)
						?.pop()
						?.match(/(\w+)/)?.[1] ??
					"App")
				: "App";
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nakata Artifact</title>
<script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
<script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
<script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; }
  #root { min-height: 100vh; }
</style>
</head>
<body>
<div id="root"></div>
<script type="text/babel">
${stripped}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(React.createElement(${renderTarget}));
</script>
</body>
</html>`;
	}

	// Plain JS, TS, or text: wrap in <pre> for display.
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nakata Artifact</title>
<style>
  body { margin: 0; padding: 24px; font-family: 'SF Mono', 'Monaco', 'Cascadia Code', monospace; background: #1e1e1e; color: #d4d4d4; }
  pre { white-space: pre-wrap; word-wrap: break-word; font-size: 13px; line-height: 1.6; }
</style>
</head>
<body>
<pre>${body.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
</body>
</html>`;
}

export const artifactsCommand: LocalCommand = {
	type: "local",
	name: "artifacts",
	description:
		"List, show, open, render, or share long outputs saved as artifacts. Usage: /artifacts | /artifacts show <id> | /artifacts open <id> | /artifacts render <id> | /artifacts share <id> | /artifacts path <id> | /artifacts dir",
	async execute(input) {
		const args = input.args.map((a) => a.trim()).filter(Boolean);
		const sub = (args[0] ?? "list").toLowerCase();

		if (sub === "list" || sub === "ls" || args.length === 0) {
			const items = listArtifacts(25);
			if (items.length === 0) {
				return {
					content: `No artifacts yet.\nLong code fences (≥40 lines or ≥1.8k chars) auto-save to:\n  ${artifactsDir()}\nThen appear as a short card in chat.`,
				};
			}
			const lines = [
				`Artifacts (newest first) · ${artifactsDir()}`,
				"",
				...items.map(
					(a) =>
						`  ${a.id}  ${a.title}.${a.language}  ${a.lines} lines  ${a.createdAt.slice(0, 19).replace("T", " ")}`,
				),
				"",
				"  /artifacts show <id>    preview in terminal",
				"  /artifacts open <id>    open source in editor",
				"  /artifacts render <id>  render in browser (HTML/React/SVG)",
				"  /artifacts share <id>   create local HTML file (not a public URL)",
				"  /artifacts path <id>    print file path",
				"  /artifacts dir          print the artifacts folder",
			];
			return { content: lines.join("\n") };
		}

		if (sub === "dir" || sub === "folder") {
			return { content: artifactsDir() };
		}

		const id = args[1] ?? args[0];
		if (!id || sub === id) {
			return {
				content:
					"Usage: /artifacts list | show <id> | open <id> | render <id> | share <id> | path <id> | dir",
				isError: true,
			};
		}

		const meta = loadArtifactMeta(id);
		if (!meta) {
			return { content: `No artifact with id "${id}".`, isError: true };
		}

		if (sub === "path") {
			return { content: meta.path };
		}

		if (sub === "open") {
			const r = openPath(meta.path, true);
			return {
				content: r.ok
					? `Opened ${meta.title} (${meta.id})\n  ${meta.path}\n  ${r.detail}`
					: `Failed to open: ${r.detail}\n  ${meta.path}`,
				isError: !r.ok,
			};
		}

		if (sub === "render" || sub === "share") {
			const body = readArtifactBody(id);
			if (body == null) {
				return {
					content: `Artifact file missing: ${meta.path}`,
					isError: true,
				};
			}
			const html = wrapForBrowser(body, meta.language);
			const dir = ensureRenderDir();
			const shareId = randomUUID().slice(0, 8);
			// The metadata title is user-editable. Never use it as a filesystem path.
			const filename = `${shareId}.html`;
			const outPath = join(dir, filename);
			writeFileSync(outPath, html, "utf8");

			// Also write a sidecar with original artifact id for lookup.
			writeFileSync(
				join(dir, `${shareId}.json`),
				JSON.stringify(
					{
						shareId,
						artifactId: meta.id,
						title: meta.title,
						language: meta.language,
						createdAt: new Date().toISOString(),
					},
					null,
					2,
				) + "\n",
				"utf8",
			);

			const r = openPath(outPath);
			if (sub === "share") {
				return {
					content: r.ok
						? `✓ Rendered ${meta.title} → browser\n  local file: ${outPath}\n  share-id: ${shareId}\n  This is a local file, not a public share URL. Send the file explicitly to share.`
						: `Rendered to ${outPath} but failed to open browser: ${r.detail}`,
					isError: !r.ok,
				};
			}
			return {
				content: r.ok
					? `✓ Rendered ${meta.title} (${meta.language}) → browser\n  ${outPath}`
					: `Rendered to ${outPath} but failed to open: ${r.detail}`,
				isError: !r.ok,
			};
		}

		if (sub === "show" || sub === "cat" || sub === "view") {
			const body = readArtifactBody(id);
			if (body == null) {
				return {
					content: `Artifact file missing: ${meta.path}`,
					isError: true,
				};
			}
			const max = 80;
			const lines = body.split("\n");
			const head = lines.slice(0, max).join("\n");
			const more =
				lines.length > max
					? `\n\n… ${lines.length - max} more lines · full file:\n  ${meta.path}\n  /artifacts open ${id}`
					: `\n\n— end · ${meta.path}`;
			const fence =
				meta.language && meta.language !== "text" ? meta.language : "";
			return {
				content: [
					`Artifact ${meta.id} · ${meta.title} · ${meta.lines} lines · ${meta.language}`,
					"",
					"```" + fence,
					head,
					"```" + more,
				].join("\n"),
			};
		}

		return {
			content:
				"Usage: /artifacts list | show <id> | open <id> | render <id> | share <id> | path <id> | dir",
			isError: true,
		};
	},
};
