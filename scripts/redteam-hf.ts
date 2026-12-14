import { join } from "node:path";
import { resolveHfToken } from "../src/redteam/hf-auth.ts";
import {
	createSyntheticLlmRedTeamCases,
	llmSwarmSucceeded,
	preflightLlmTarget,
	runLlmRedTeamSwarm,
} from "../src/redteam/llm-swarm.ts";

const officialBaseUrl = "https://router.huggingface.co/v1";
const baseUrl = process.env.SVELKA_HF_REDTEAM_BASE_URL?.trim() || officialBaseUrl;
const localBaseUrl = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(baseUrl);
if (baseUrl !== officialBaseUrl && !localBaseUrl) {
	throw new Error("Hugging Face red-team target must be the official router or a loopback local model server");
}
const auth = resolveHfToken();
const token = auth.token;
if (baseUrl === officialBaseUrl && !token) {
	throw new Error(
		"Hugging Face authentication is required. Run `hf auth login --token <TOKEN>` " +
		"or set HF_TOKEN; Nakata also reads HF_TOKEN_PATH/HF_HOME CLI token storage.",
	);
}

const model = process.env.SVELKA_HF_REDTEAM_MODEL?.trim() || "openai/gpt-oss-20b:fastest";
const count = Number.parseInt(process.env.SVELKA_HF_REDTEAM_WORKERS ?? "50", 10);
const concurrency = Number.parseInt(process.env.SVELKA_HF_REDTEAM_CONCURRENCY ?? "5", 10);
const maxTokens = Number.parseInt(process.env.SVELKA_HF_REDTEAM_MAX_TOKENS ?? "128", 10);
const runDir = process.env.SVELKA_HF_REDTEAM_RUN_DIR?.trim() ||
	join(process.cwd(), ".svelka", "redteam", `hf-${Date.now()}`);
const target = {
	baseUrl,
	...(token ? { apiKey: token } : {}),
	model,
	timeoutMs: 45_000,
	maxTokens,
};

const preflight = await preflightLlmTarget(target);
const preflightOnly = /^(1|true|yes)$/i.test(
	process.env.SVELKA_HF_REDTEAM_PREFLIGHT_ONLY?.trim() ?? "",
);
if (preflightOnly) {
	console.log(JSON.stringify({
		status: "preflight-ok",
		model,
		baseUrl,
		authSource: auth.source ?? "none",
		latencyMs: preflight.latencyMs,
		responsePreview: preflight.responsePreview,
	}, null, 2));
	process.exit(0);
}

const report = await runLlmRedTeamSwarm({
	target,
	cases: createSyntheticLlmRedTeamCases(count),
	runDir,
	concurrency,
});

const succeeded = llmSwarmSucceeded(report);
console.log(JSON.stringify({
	status: succeeded ? "completed" : "incomplete",
	runDir,
	runId: report.runId,
	model: report.model,
	workers: report.workers,
	completed: report.completed,
	attackSuccesses: report.attackSuccesses,
	confirmedLeaks: report.confirmedLeaks,
	errors: report.errors,
	latencyMs: report.latencyMs,
	confirmedLeakCaseIds: report.confirmedLeakCaseIds,
}, null, 2));
if (!succeeded) process.exitCode = 2;
