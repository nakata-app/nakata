import { spawnSync } from "node:child_process";
import type { Theme } from "../../tui2/shared/theme.ts";
import { colorToAnsi, getTheme, loadThemeName } from "../../tui2/shared/theme.ts";

export interface RunResult {
  stdout: string;
  exitCode: number;
}

type ThemeColorKey = Exclude<keyof Theme, "name" | "presentation" | "markdown">;

/** Colorize unified git diff output with theme-aware ANSI codes.
 *  Respects NO_COLOR env var (returns raw text). */
export function colorizeDiff(raw: string, theme?: Theme): string {
  if (process.env.NO_COLOR) return raw;
  const t = theme ?? getTheme(loadThemeName());

  const reset = "\x1b[0m";
  // foreground helpers
  // screenBg is optional on Theme; coerce so colorToAnsi always gets a string.
  const fg = (k: ThemeColorKey) => colorToAnsi(t[k] ?? "") || "";
  // dim variant: use thinking/system colour with faint attribute
  const dim = (k: ThemeColorKey) => `\x1b[2m${fg(k)}`;

  const add = fg("toolOk");
  const del = fg("toolError");
  const hunk = fg("header");       // @@ hunk headers
  const meta = dim("system");      // diff --git, index lines
  const fileA = dim("toolError");  // --- a/...
  const fileB = dim("toolOk");     // +++ b/...

  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (/^diff --git /.test(line))       out.push(`${meta}${line}${reset}`);
    else if (/^index [0-9a-f]+/.test(line)) out.push(`${meta}${line}${reset}`);
    else if (/^--- /.test(line))         out.push(`${fileA}${line}${reset}`);
    else if (/^\+\+\+ /.test(line))      out.push(`${fileB}${line}${reset}`);
    else if (/^@@ .+ @@/.test(line))     out.push(`${hunk}${line}${reset}`);
    else if (/^\+/.test(line))           out.push(`${add}${line}${reset}`);
    else if (/^-/.test(line))            out.push(`${del}${line}${reset}`);
    else                                 out.push(line);
  }
  return out.join("\n");
}

export function runSafe(argv: string[], cwd: string): RunResult {
  try {
    const r = spawnSync(argv[0], argv.slice(1), {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 5 * 1024 * 1024,
    });
    if (r.error) {
      const msg = r.error.message.includes("ENOENT")
        ? `${argv[0]} not found (not in PATH)`
        : `error: ${r.error.message}`;
      return { stdout: msg, exitCode: -1 };
    }
    const out = ((r.stdout as string) ?? "") + ((r.stderr as string) ?? "");
    return { stdout: out, exitCode: r.status ?? -1 };
  } catch (err: unknown) {
    return { stdout: `error: ${String(err)}`, exitCode: -1 };
  }
}

export function clip(text: string, maxLines: number): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  return lines.slice(0, maxLines).join("\n") + `\n\n(clipped, ${lines.length} lines total)`;
}

export function ghGuard(cwd: string): string | null {
  const ver = runSafe(["gh", "--version"], cwd);
  if (ver.exitCode !== 0) return "gh is not installed (not found in PATH). Install: https://cli.github.com";
  const auth = runSafe(["gh", "auth", "status"], cwd);
  if (auth.exitCode !== 0) return "gh auth login required (run it in your terminal)";
  return null;
}
