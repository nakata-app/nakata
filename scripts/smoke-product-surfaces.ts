#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeModelCatalog } from "../src/provider/index.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) pass++;
	else { fail++; console.error(`FAIL ${name}`); }
}
const root = join(import.meta.dir, "..");
const read = (path: string): string => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "";

const tauri = read("apps/desktop/src-tauri/tauri.conf.json");
const desktopRust = read("apps/desktop/src-tauri/src/main.rs");
const desktopHtml = read("apps/desktop/frontend/index.html");
check("desktop has a Tauri application manifest", tauri.includes("com.nakata.desktop"));
check("desktop invokes the CLI without a shell", desktopRust.includes("Command::new") && !desktopRust.includes("sh -c"));
check("desktop bundles the CLI as a sidecar", tauri.includes("externalBin") && desktopRust.includes("sidecar_executable"));
// Assert the workspace by its stable element ids (prompt input + the proof
// surface app.js binds to), not a CSS class name: the desktop rail was
// redesigned ("proof-rail" class dropped) while keeping #proof-state/#proof-detail.
check("desktop exposes a real prompt workspace", desktopHtml.includes("prompt-input") && desktopHtml.includes("proof-state"));

const vscodePackage = read("extensions/vscode/package.json");
const vscodeSource = read("extensions/vscode/src/extension.ts");
check("VS Code extension contributes the Nakata ask command", vscodePackage.includes("nakata.ask"));
check("VS Code extension retains the legacy svelka.ask alias", vscodeSource.includes("svelka.ask"));
check("VS Code extension spawns Nakata without shell interpolation", vscodeSource.includes("spawn(") && vscodeSource.includes("shell: false"));

const action = read("action.yml");
check("repository contains a publishable GitHub Action", action.includes("runs:") && action.includes("nakata-cli"));

const npmReadme = read("npm/README.md");
check("npm install instructions use the published package name", npmReadme.includes("npm install -g nakata-cli"));
check("npm README launches Nakata", npmReadme.includes("\nnakata\n"));
const expanded = mergeModelCatalog(["zyphra/zamba-writer", "vendor/new-model", "gpt-5.4"]);
check(
	"live /models junk is NOT injected into the curated picker",
	!expanded.includes("zyphra/zamba-writer") &&
		!expanded.includes("vendor/new-model") &&
		expanded.includes("gpt-5.4") &&
		expanded.filter((model) => model === "gpt-5.4").length === 1,
);

console.error(`smoke-product-surfaces: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
