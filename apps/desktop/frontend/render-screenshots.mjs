import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const appDir = new URL("..", import.meta.url).pathname;
const chrome = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(chrome)) throw Error(`Chrome not found at ${chrome}; set CHROME_BIN`);

const outputDir = resolve(process.argv[2] ?? join(tmpdir(), "nakata-signature-screenshots"));
const scratch = mkdtempSync(join(tmpdir(), "nakata-signature-render-"));
const dist = join(scratch, "dist");
const scenarios = ["current", "home", "guided", "swarm"];
const themes = ["dark", "light"];
const heights = { current: 900, home: 900, guided: 1280, swarm: 1560 };
const decode = (value) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

function runChrome(scenario, theme, output) {
	const profile = join(scratch, `profile-${scenario}-${theme}`);
	const url = `${pathToFileURL(join(dist, "harness.html")).href}?visual=${scenario}&theme=${theme}`;
	const args = [
		"--headless=new",
		"--disable-gpu",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-default-apps",
		"--disable-extensions",
		"--disable-sync",
		"--no-first-run",
		"--no-default-browser-check",
		"--force-device-scale-factor=1",
		`--window-size=1440,${heights[scenario]}`,
		"--virtual-time-budget=5000",
		`--user-data-dir=${profile}`,
		"--dump-dom",
		`--screenshot=${output}`,
		url,
	];
	const run = spawnSync(chrome, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 45_000 });
	if (run.status !== 0) throw Error(`Chrome ${scenario}/${theme} exited ${run.status ?? run.signal}: ${run.error ?? run.stderr}`);
	return run.stdout ?? "";
}

try {
	execFileSync("bun", ["build", "./frontend/index.html", "--outdir", dist, "--minify"], { cwd: appDir, stdio: "inherit" });
	execFileSync("bun", ["frontend/make-harness.mjs"], {
		cwd: appDir,
		stdio: "inherit",
		env: { ...process.env, NAKATA_HARNESS_DIST: dist, NAKATA_HARNESS_DRIVER: "visual-harness-driver.js" },
	});
	const captures = [];
	for (const scenario of scenarios) {
		for (const theme of themes) {
			const name = `signature-${scenario}-${theme}.png`;
			const staged = join(scratch, name);
			const dom = runChrome(scenario, theme, staged);
			const match = dom.match(/<pre id="visual-harness-report"[^>]*>([\s\S]*?)<\/pre>/);
			if (!match) throw Error(`No visual report for ${scenario}/${theme}`);
			const result = JSON.parse(decode(match[1]));
			if (!result.ok || result.scenario !== scenario || result.theme !== theme) {
				throw Error(`Visual check failed for ${scenario}/${theme}: ${JSON.stringify(result)}`);
			}
			const png = readFileSync(staged);
			if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw Error(`Invalid PNG for ${scenario}/${theme}`);
			const size = [png.readUInt32BE(16), png.readUInt32BE(20)];
			if (size[0] !== 1440 || size[1] !== heights[scenario]) throw Error(`Wrong image size for ${scenario}/${theme}: ${size.join("x")}`);
			captures.push({ name, staged, sha256: createHash("sha256").update(png).digest("hex"), size, state: result });
			console.log(`PASS ${scenario}/${theme} ${size.join("x")} ${captures.at(-1).sha256.slice(0, 12)}`);
		}
	}
	mkdirSync(outputDir, { recursive: true });
	for (const capture of captures) copyFileSync(capture.staged, join(outputDir, capture.name));
	writeFileSync(join(outputDir, "manifest.json"), `${JSON.stringify(captures.map(({ staged, ...capture }) => capture), null, 2)}\n`);
	console.log(`Wrote ${captures.length} labelled synthetic screenshots to ${outputDir}`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
