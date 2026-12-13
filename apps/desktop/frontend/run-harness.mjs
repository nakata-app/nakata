// One-command visual harness: build the frontend, inline it into
// dist/harness.html, drive it in headless Chrome and print the PASS/FAIL
// report. Exit code 1 on any FAIL or if the report never appears.
//
// Runs at the app's real default window size (tauri.conf.json 1280x820).
// Chrome's headless default is 800x600, where the responsive layout
// collapses the left panel and the wordmark/drag checks fail for reasons
// that have nothing to do with the code under test.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const appDir = new URL("..", import.meta.url).pathname;
const dist = process.env.NAKATA_HARNESS_DIST ?? join(appDir, "dist");
const chrome =
	process.env.CHROME_BIN ??
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(chrome)) {
	console.error(`Chrome not found at ${chrome}; set CHROME_BIN.`);
	process.exit(2);
}

if (process.env.NAKATA_HARNESS_DIST) {
	execFileSync("bun", ["build", "./frontend/index.html", "--outdir", dist, "--minify"], { cwd: appDir, stdio: "inherit" });
} else {
	execFileSync("bun", ["run", "frontend:build"], { cwd: appDir, stdio: "inherit" });
}
execFileSync("bun", ["frontend/make-harness.mjs"], { cwd: appDir, stdio: "inherit" });

// Browser automation runs headlessly with real time via isolated CDP, not
// Chrome virtual time or the user's visible browser windows.
process.env.NAKATA_HARNESS_PAGE = join(dist, "harness.html");
await import("./headless-cdp-runner.mjs");
