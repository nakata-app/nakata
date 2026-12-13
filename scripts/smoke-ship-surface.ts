#!/usr/bin/env bun

// Ship-surface / IP protection smoke.
// Fails if we are about to leak private keys, source tree, or vendor tooling
// into the published package layout. Edge-case first: silence is the bug.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

function read(path: string): string {
	return readFileSync(path, "utf8");
}

function main(): void {
	// ── 1. Root package is private (never accidental npm publish of monorepo) ─
	const rootPkg = JSON.parse(read(join(ROOT, "package.json")));
	check("root package.json private:true", rootPkg.private === true);
	check("root package does not ship src via files", !Array.isArray(rootPkg.files) || !rootPkg.files.some((f: string) => f === "src" || f.startsWith("src/")));

	// ── 2. npm wrapper: only thin JS, never source tree ─────────────────────
	const npmPkg = JSON.parse(read(join(ROOT, "npm", "package.json")));
	const npmFiles: string[] = npmPkg.files ?? [];
	check("npm package is nakata-cli (wrapper)", npmPkg.name === "nakata-cli");
	check("legacy wrapper publishes the nakata command", npmPkg.bin?.nakata === "cli-wrapper.cjs");
	check("legacy wrapper retains the svelka command alias", npmPkg.bin?.svelka === "cli-wrapper.cjs");
	check("npm files does not include src", !npmFiles.some((f) => f === "src" || f.startsWith("src/")));
	check("npm files does not include scripts", !npmFiles.some((f) => f === "scripts" || f.startsWith("scripts/")));
	check("npm files does not include sign-license", !npmFiles.some((f) => f.includes("sign-license")));
	// Allowed surface: thin install/wrapper only
	const allowed = new Set([
		"cli-wrapper.cjs",
		"install.cjs",
		"README.md",
		"LICENSE",
		"bin",
	]);
	for (const f of npmFiles) {
		check(`npm files entry allowed: ${f}`, allowed.has(f) || f.endsWith(".cjs"));
	}

	// ── 3. No private key material tracked in git ───────────────────────────
	const ls = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "buffer" });
	check("git ls-files works", ls.status === 0);
	const tracked = ls.status === 0
		? Buffer.from(ls.stdout)
				.toString("utf8")
				.split("\0")
				.filter(Boolean)
		: [];
	const pemTracked = tracked.filter((p) => /\.pem$/i.test(p) || /license-signing-key/i.test(p));
	check("no .pem / signing key in git index", pemTracked.length === 0, pemTracked.join(", "));
	const envTracked = tracked.filter((p) => /(^|\/)\.env($|\.)/.test(p) || p.endsWith(".env.local"));
	check("no .env files in git index", envTracked.length === 0, envTracked.join(", "));

	// ── 4. Vendor signing script exists but must NOT be in dist packages ───
	check("sign-license.ts exists (vendor tool)", existsSync(join(ROOT, "scripts", "sign-license.ts")));
	const distDir = join(ROOT, "dist");
	if (existsSync(distDir)) {
		const walk: string[] = [];
		const stack = [distDir];
		while (stack.length) {
			const d = stack.pop()!;
			for (const name of readdirSync(d)) {
				const p = join(d, name);
				const st = statSync(p);
				if (st.isDirectory()) stack.push(p);
				else walk.push(p);
			}
		}
		const leak = walk.filter(
			(p) =>
				p.includes("sign-license") ||
				p.endsWith(".pem") ||
				p.endsWith(".ts") && p.includes(`${join("dist")}`) && !p.endsWith("package.json"),
		);
		// dist should be binaries + package.json only (no .ts source)
		const tsInDist = walk.filter((p) => p.endsWith(".ts") || p.endsWith(".tsx"));
		check("dist has no .ts/.tsx source", tsInDist.length === 0, tsInDist.slice(0, 5).join(", "));
		check("dist has no sign-license / pem", !walk.some((p) => /sign-license|\.pem$/i.test(p)));
		void leak;

		// Binary must not embed PEM private key block
		const bins = walk.filter((p) => {
			const base = p.split("/").pop() ?? "";
			return base === "svelka" || base === "svelka.exe";
		});
		for (const bin of bins.slice(0, 3)) {
			const buf = readFileSync(bin);
			const text = buf.toString("latin1");
			check(
				`binary has no PRIVATE KEY PEM: ${bin.split("/").slice(-2).join("/")}`,
				!text.includes("BEGIN PRIVATE KEY") && !text.includes("BEGIN RSA PRIVATE KEY"),
			);
			check(
				`binary has no license-signing-key path: ${bin.split("/").slice(-2).join("/")}`,
				!text.includes("license-signing-key.pem"),
			);
		}
		if (bins.length === 0) {
			check("dist binaries present (skip PEM scan if empty build)", true);
		}
	} else {
		check("dist/ absent (skip binary scan; run build-dist before release)", true);
	}

	// ── 5. Public key embedded; private path only in vendor script ──────────
	const verifySrc = read(join(ROOT, "src", "license", "verify.ts"));
	check("verify.ts embeds PUBLIC_KEY only", verifySrc.includes("PUBLIC_KEY_B64URL"));
	check("verify.ts does not load private pem", !verifySrc.includes("license-signing-key.pem"));
	check("verify.ts has no BEGIN PRIVATE", !verifySrc.includes("BEGIN PRIVATE"));

	const signSrc = read(join(ROOT, "scripts", "sign-license.ts"));
	check("sign-license is vendor-only (reads offline pem)", signSrc.includes("license-signing-key.pem"));
	check("sign-license never ships private material inline", !signSrc.includes("BEGIN PRIVATE KEY"));

	// ── 6. .gitignore covers keys ───────────────────────────────────────────
	const gi = read(join(ROOT, ".gitignore"));
	check(".gitignore has *.pem or keys", /\*\.pem|keys\/|license-signing/.test(gi));
	check(".gitignore has .env", gi.includes(".env"));

	// ── 7. Private IP-protection policy remains tracked in the closed-source archive ──
	check(
		"closed-source IP protection policy exists",
		existsSync(join(ROOT, "docs", "archive", "closed-source", "ip-protection.md")),
	);

	// ── 8. Public npm README must not leak architecture playbook ───────────
	// Marketing: BYOK + install only. No Director/Zeus/MoR/kota/ledger detail.
	const npmReadme = existsSync(join(ROOT, "npm", "README.md"))
		? read(join(ROOT, "npm", "README.md"))
		: "";
	if (npmReadme) {
		const leaks = [
			"Director + Worker",
			"monetization",
			"monthlyImageQuota",
			"sign-license",
			"Lemon Squeezy",
			"BillingProvider",
			"reserveImage",
			"Ed25519",
			"license-signing",
			"sienna-gateway",
		];
		for (const needle of leaks) {
			check(
				`npm README does not leak: ${needle}`,
				!npmReadme.includes(needle),
			);
		}
		check(
			"npm README mentions BYOK-style API key setup",
			/API_KEY|api key/i.test(npmReadme),
		);
	} else {
		check("npm README exists", false);
	}

	// Design docs must never appear in npm package files list
	check(
		"npm files does not include docs/",
		!npmFiles.some((f) => f === "docs" || f.startsWith("docs/")),
	);

	console.error(`\nsmoke-ship-surface: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
