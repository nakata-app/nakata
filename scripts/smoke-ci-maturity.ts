#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean): void {
	if (condition) {
		passed++;
		console.error(`  ok   ${name}`);
	} else {
		failed++;
		console.error(`  FAIL ${name}`);
	}
}

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
	packageManager?: string;
};
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const ciMacos = readFileSync(join(root, ".github/workflows/ci-macos.yml"), "utf8");

check("package pins the Bun toolchain", pkg.packageManager === "bun@1.4.4");
check("CI installs the pinned Bun version", ci.includes("bun-version: 1.4.4") && ciMacos.includes("bun-version: 1.4.4"));
check("CI does not float on latest Bun", !ci.includes("bun-version: latest") && !ciMacos.includes("bun-version: latest"));
check("CI has a macOS validation job", /runs-on:\s+macos-latest/.test(ciMacos));
check("macOS validation compiles the release binary", ciMacos.includes("run: bun run build"));

console.error(`\nci-maturity: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
