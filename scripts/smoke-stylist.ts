#!/usr/bin/env bun

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStylistArgs } from "../src/commands/builtin/stylist.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import {
	parseStylingPlan,
	parseStylistEvaluation,
	resolveStylistModel,
	runStylist,
	type StylistDeps,
} from "../src/stylist/core.ts";
import { completeWithOAuthCli } from "../src/stylist/oauth-cli.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const plan = {
	title: "Quiet Structure",
	direction: "minimal tailoring",
	palette: ["stone", "cream"],
	supportingItems: ["linen shirt", "loafer"],
	pose: "relaxed full body",
	set: "warm studio",
	mustPreserve: ["waistband", "pocket placement"],
	negativeConstraints: ["no garment redesign"],
	generationPrompt: "Editorial full-body fashion portrait preserving the reference garment.",
};
const evaluation = {
	garmentFidelity: 92,
	identityConsistency: 88,
	anatomy: 90,
	stylingCoherence: 91,
	imageQuality: 89,
	instructionCompliance: 94,
	backgroundCompliance: 96,
	overall: 91,
	verdict: "PASS",
	evidence: ["Garment construction matches.", "Identity remains consistent."],
};

async function main(): Promise<void> {
	const parsed = parseStylistArgs([
		"--person", "person.jpg",
		"--garment", "trouser.jpg",
		"--brief", "summer",
		"--engine", "nano",
	]);
	check("stylist args parse person + garment", parsed.personPath === "person.jpg" && parsed.garmentPath === "trouser.jpg");
	check("stylist args parse selected engine", parsed.engine === "nano");
	check("stylist defaults portrait 3:4 and 2K", parsed.aspect === "3:4" && parsed.resolution === "2K");
	check("stylist rejects missing references", (() => {
		try { parseStylistArgs(["--person", "x.jpg"]); return false; } catch { return true; }
	})());
	check("stylist rejects unknown engines", (() => {
		try {
			parseStylistArgs(["--person", "p.jpg", "--garment", "g.jpg", "--engine", "bad"]);
			return false;
		} catch { return true; }
	})());

	check("plan parser accepts strict JSON", parseStylingPlan(JSON.stringify(plan)).title === plan.title);
	check("plan parser accepts fenced JSON", parseStylingPlan(`\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``).direction === plan.direction);
	check("evaluation parser accepts scores + verdict", parseStylistEvaluation(JSON.stringify(evaluation)).overall === 91);
	check("quality gate overrides a contradictory model PASS", parseStylistEvaluation(JSON.stringify({
		...evaluation,
		garmentFidelity: 40,
		verdict: "PASS",
	})).verdict === "FAIL");
	check("nano maps to Nano Banana Pro", resolveStylistModel("nano") === "nakata-pro");
	check("gpt-image-2 maps to GPT-2 image backend", resolveStylistModel("gpt-image-2") === "gpt-2");
	check("auto currently prefers Nano Banana Pro", resolveStylistModel("auto") === "nakata-pro");

	let completion = 0;
	let generatedModel = "";
	const deps: StylistDeps = {
		apiKey: () => "test-key",
		loadImages: (paths) => paths.map((path) => ({ mediaType: "image/jpeg", data: path })),
		validate: async (_model, paths) => ({
			ok: true,
			files: paths.map((path) => ({ path })),
			errors: [],
		}),
		upload: async (path) => `https://upload.test/${path}`,
		generate: async (input) => {
			generatedModel = input.model;
			return {
				path: "generated.jpg",
				modelLabel: "Nakata",
				realModel: "nano-banana-2",
			};
		},
		complete: async () => JSON.stringify(completion++ === 0 ? plan : evaluation),
	};
	const result = await runStylist(parsed, deps);
	check("stylist executes director then evaluator", completion === 2);
	check("stylist routes selected generator", generatedModel === "nakata-pro");
	check("stylist returns generated path", result.generation.path === "generated.jpg");
	check("stylist returns independent PASS evaluation", result.evaluation.verdict === "PASS");

	const registry = buildCommandRegistry();
	check("/stylist is registered (alias)", registry.has("stylist"));
	check("/director is registered", registry.has("director"));
	check("/director is a local command", registry.get("director")?.type === "local");

	const fakeRoot = mkdtempSync(join(tmpdir(), "stylist-extcli-fake-"));
	try {
		const fakeCli = join(fakeRoot, "extcli");
		writeFileSync(
			fakeCli,
			`#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out="$1"; fi
  shift
done
printf '%s' '${JSON.stringify(plan)}' > "$out"
`,
			"utf8",
		);
		chmodSync(fakeCli, 0o755);
		const oauthResult = await completeWithOAuthCli({
			phase: "plan",
			system: "system",
			user: "user",
			imagePaths: [],
			cliBin: fakeCli,
		});
		check("OAuth CLI adapter reads the structured output file", parseStylingPlan(oauthResult).title === plan.title);
	} finally {
		rmSync(fakeRoot, { recursive: true, force: true });
	}

	console.error(`\nsmoke-stylist: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
