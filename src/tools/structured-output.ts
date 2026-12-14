// Svelka StructuredOutput tool, validate a JSON value against a JSON Schema at the
// tool layer. The model puts the value it wants to commit in `data` and the target
// shape in `schema`; the tool either confirms (returning the canonical JSON) or
// reports the exact validation error so the model can correct and retry. This is
// the standalone counterpart of the workflow runtime's agent({schema}) check, made
// available to the main model outside any workflow.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { validateSchema } from "../utils/schema-validate.ts";

export const structuredOutputTool: Tool = {
	name: "StructuredOutput",
	description:
		"Validate a JSON value against a JSON Schema and commit it as structured " +
		"output. Put the value in `data` and the schema in `schema`. On a match the " +
		"tool returns the canonical JSON; on a mismatch it returns the exact error " +
		"(e.g. a missing required field or a type/enum/range violation) so you can " +
		"fix `data` and call again. Use this to produce machine-checkable output " +
		"instead of free text. Supported schema keywords: type (object/array/string/" +
		"number/boolean), properties, required, items, enum, minimum, maximum.",
	inputSchema: {
		type: "object",
		properties: {
			data: {
				description:
					"The JSON value to validate (object, array, or scalar). May be any type.",
			},
			schema: {
				type: "object",
				description: "The JSON Schema (draft-07 subset) the data must satisfy.",
			},
		},
		required: ["data", "schema"],
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		if (!("data" in input) || input.data === undefined) {
			// undefined cannot round-trip through JSON (JSON.stringify(undefined) is
			// the literal `undefined`, not valid JSON), so reject it like a missing key.
			return { content: "data is required", isError: true };
		}
		const schema = input.schema;
		if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
			return {
				content: "schema is required and must be a JSON Schema object",
				isError: true,
			};
		}

		const err = validateSchema(input.data, schema as Record<string, unknown>);
		if (err) {
			return {
				content: `schema validation FAILED: ${err}. Fix 'data' and call StructuredOutput again.`,
				isError: true,
			};
		}

		// Valid: echo the canonical JSON so the caller (or a downstream reader) has a
		// stable, confirmed representation.
		return {
			content: `valid\n${JSON.stringify(input.data, null, 2)}`,
		};
	},
};
