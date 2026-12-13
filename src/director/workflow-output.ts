import { attestVerificationEvidence, type VerificationScope } from "../agent/verification-receipts.ts";
import { parseWorkerEvidence } from "../swarm/evidence.ts";
import { validateSchema } from "../utils/schema-validate.ts";

/** Only format/schema errors may consume the one allowed repair attempt. */
export class WorkflowSchemaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkflowSchemaError";
	}
}

/** Used for fresh results AND restored cache entries. Never returns invalid raw text. */
export function validateWorkflowOutput(
	text: string,
	schema?: Record<string, unknown>,
	verifier = false,
	verificationScope?: VerificationScope,
): string {
	let output = text;
	if (schema) {
		const trimmed = text.trim();
		const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
		let parsed: unknown;
		try {
			parsed = JSON.parse(fence ? fence[1]! : trimmed);
		} catch {
			throw new WorkflowSchemaError("Workflow output is not valid JSON");
		}
		const error = validateSchema(parsed, schema);
		if (error) throw new WorkflowSchemaError(`Workflow schema validation failed: ${error}`);
		output = JSON.stringify(parsed);
	}
	// A custom JSON schema cannot disable the verifier's independent acceptance gate.
	if (!schema || verifier) {
		const evidence = parseWorkerEvidence(schema ? `SVELKA_EVIDENCE: ${output}` : output);
		if (!evidence) throw new WorkflowSchemaError("missing valid SVELKA_EVIDENCE contract");
		if (evidence.verdict === "fail" || (verifier && evidence.verdict !== "pass")) {
			throw new Error(`independent verifier did not pass: ${evidence.summary}`);
		}
		if (verifier) attestVerificationEvidence(evidence, verificationScope);
	}
	return output;
}
