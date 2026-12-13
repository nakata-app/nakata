import { execFile } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STRING_ARRAY = { type: "array", items: { type: "string" } };

const PLAN_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		title: { type: "string" },
		direction: { type: "string" },
		palette: STRING_ARRAY,
		supportingItems: STRING_ARRAY,
		pose: { type: "string" },
		set: { type: "string" },
		mustPreserve: STRING_ARRAY,
		negativeConstraints: STRING_ARRAY,
		generationPrompt: { type: "string" },
	},
	required: [
		"title", "direction", "palette", "supportingItems", "pose", "set",
		"mustPreserve", "negativeConstraints", "generationPrompt",
	],
};

const EVALUATION_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		garmentFidelity: { type: "number" },
		identityConsistency: { type: "number" },
		anatomy: { type: "number" },
		stylingCoherence: { type: "number" },
		imageQuality: { type: "number" },
		instructionCompliance: { type: "number" },
		backgroundCompliance: { type: "number" },
		overall: { type: "number" },
		verdict: { type: "string", enum: ["PASS", "FAIL"] },
		evidence: STRING_ARRAY,
	},
	required: [
		"garmentFidelity", "identityConsistency", "anatomy",
		"stylingCoherence", "imageQuality", "instructionCompliance",
		"backgroundCompliance", "overall", "verdict", "evidence",
	],
};

export type OAuthStylistPhase = "plan" | "evaluation";

function run(
	command: string,
	args: string[],
	timeoutMs: number,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			command,
			args,
			{ timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
			(error, _stdout, stderr) => {
				if (!error) {
					resolve();
					return;
				}
				const detail = stderr.trim().slice(-1000);
				reject(new Error(detail || error.message));
			},
		);
		// The CLI appends piped stdin to the prompt. execFile creates a writable
		// stdin pipe by default; close it immediately or the CLI waits forever for
		// "additional input from stdin".
		child.stdin?.end();
	});
}

/** Use the installed OAuth CLI + its ChatGPT auth as a structured vision
 * completer. This is the zero-extra-API-key path for the stylist Director. */
export async function completeWithOAuthCli(input: {
	phase: OAuthStylistPhase;
	system: string;
	user: string;
	imagePaths: string[];
	model?: string;
	cliBin?: string;
	timeoutMs?: number;
}): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "svelka-stylist-oauth-"));
	const schemaPath = join(dir, "schema.json");
	const outputPath = join(dir, "output.json");
	try {
		writeFileSync(
			schemaPath,
			JSON.stringify(input.phase === "plan" ? PLAN_SCHEMA : EVALUATION_SCHEMA),
			"utf8",
		);
		const args = [
			"exec",
			"--ephemeral",
			"--skip-git-repo-check",
			"--sandbox",
			"read-only",
			"--ignore-user-config",
			"--ignore-rules",
			"-C",
			tmpdir(),
			"-m",
			input.model ?? "gpt-5.5",
			...input.imagePaths.flatMap((path) => ["-i", path]),
			"--output-schema",
			schemaPath,
			"-o",
			outputPath,
			`${input.system}\n\n${input.user}\n\nReturn only the schema result. Do not use tools.`,
		];
		await run(input.cliBin ?? "codex", args, input.timeoutMs ?? 240_000);
		return readFileSync(outputPath, "utf8").trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
