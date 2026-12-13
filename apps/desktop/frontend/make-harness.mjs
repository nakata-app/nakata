// Generate dist/harness.html as a SINGLE self-contained file: the built bundle
// (which has no import statements), the Tauri mock, and the click-through
// driver are all inlined. This lets headless Chrome load it via file:// where
// localhost HTTP access may be blocked by macOS network permissions.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dist = process.env.NAKATA_HARNESS_DIST ?? new URL("../dist/", import.meta.url).pathname;
const driverName = process.env.NAKATA_HARNESS_DRIVER ?? "harness-driver.js";
const html = readFileSync(join(dist, "index.html"), "utf8");
const head = readFileSync(new URL("./harness-head.js", import.meta.url), "utf8");
const driver = readFileSync(
	new URL(`./${driverName}`, import.meta.url),
	"utf8",
);

const entryMatch = html.match(/src="\.\/(index-[a-z0-9]+\.js)"/);
if (!entryMatch) throw new Error("No bundle entry script found in dist/index.html");
const entry = entryMatch[1];
const cssMatch = html.match(/href="\.\/(index-[a-z0-9]+\.css)"/);
const css = cssMatch ? cssMatch[1] : null;
const cssText = css
	? readFileSync(join(dist, css), "utf8")
	: "";
const bundle = readFileSync(join(dist, entry), "utf8");

// Replace the external script/css references with inlined content. Replacement
// FUNCTIONS are mandatory here: the minified bundle is full of `$&`/`$'`/`` $` ``
// sequences which String.replace would expand as replacement patterns.
const inlined = html
	.replace(/<title>[^<]*<\/title>/, () => driverName === "visual-harness-driver.js"
		? "<title>visual harness</title>"
		: `<title>harness</title><script>window.__NAKATA_LEGACY_LAYOUT__=true;try{localStorage.setItem("nakata.ui.interface.v1","signature")}catch{}</script>`)
	.replace("</head>", () => driverName === "visual-harness-driver.js"
		? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:"></head>`
		: "</head>")
	.replace(
		new RegExp('<link rel="stylesheet" crossorigin href="\\./' + css + '">'),
		() => `<style>${cssText}</style>`,
	)
	.replace(
		new RegExp('<script type="module" crossorigin src="\\./' + entry + '"></script>'),
		// The driver gets its OWN module script. Concatenating it into the bundle's
		// module made its top-level `const H`/`$`/`all` collide with whatever short
		// names the minifier picked ("Identifier 'H' has already been declared"),
		// so the harness died before its first check. Module scripts run in
		// document order, so the driver still starts after the bundle.
		() =>
			`<script>${head}</script>\n\t\t<script type="module">${bundle}</script>\n\t\t<script type="module">${driver}</script>`,
	);

writeFileSync(join(dist, "harness.html"), inlined);
console.log(
	`wrote inline ${join(dist, "harness.html")}`,
	`(${(inlined.length / 1024).toFixed(0)} KB)`,
);
