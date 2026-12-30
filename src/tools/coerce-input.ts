/**
 * Schema-guided coercion for model-emitted tool inputs.
 *
 * OpenAI-compatible models (DeepSeek, GLM, Qwen, MiniMax) and XML-style tool
 * markup parsers routinely double-encode nested array/object arguments as JSON
 * strings (e.g. AskUserQuestion receiving `questions: "[{...}]"` instead of an
 * array). Coercing against the declared JSON Schema restores the intended value
 * before validation and execution without mutating fields declared as strings.
 */

type JsonSchema = Record<string, unknown>;

const MAX_DEPTH = 8;
const NUMERIC_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaTypes(schema: JsonSchema | undefined): string[] {
	if (!schema) return [];
	if (typeof schema.type === "string") return [schema.type];
	if (Array.isArray(schema.type)) {
		return schema.type.filter((t): t is string => typeof t === "string");
	}
	return [];
}

function coerceArrayItems(schema: JsonSchema, arr: unknown[], depth: number): unknown[] {
	const itemSchema = isPlainObject(schema.items) ? schema.items : undefined;
	if (!itemSchema) return arr;
	let changed = false;
	const next = arr.map((item) => {
		const coerced = coerceValue(itemSchema, item, depth + 1);
		if (coerced !== item) changed = true;
		return coerced;
	});
	return changed ? next : arr;
}

function coerceObjectProps(
	schema: JsonSchema,
	obj: Record<string, unknown>,
	depth: number,
): Record<string, unknown> {
	const props = isPlainObject(schema.properties) ? schema.properties : undefined;
	if (!props) return obj;
	let changed = false;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		const propSchema = isPlainObject(props[key]) ? (props[key] as JsonSchema) : undefined;
		const coerced = propSchema ? coerceValue(propSchema, value, depth + 1) : value;
		if (coerced !== value) changed = true;
		out[key] = coerced;
	}
	return changed ? out : obj;
}

function coerceValue(schema: JsonSchema | undefined, value: unknown, depth: number): unknown {
	if (!schema || depth > MAX_DEPTH) return value;
	const types = schemaTypes(schema);

	if (typeof value === "string") {
		if (types.includes("string")) return value;
		const trimmed = value.trim();

		if (types.includes("array") && trimmed.startsWith("[")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (Array.isArray(parsed)) {
					return coerceArrayItems(schema, parsed, depth);
				}
			} catch {
				return value;
			}
		}

		if (types.includes("object") && trimmed.startsWith("{")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (isPlainObject(parsed)) {
					return coerceObjectProps(schema, parsed, depth);
				}
			} catch {
				return value;
			}
		}

		if (types.includes("boolean")) {
			const lower = trimmed.toLowerCase();
			if (lower === "true") return true;
			if (lower === "false") return false;
		}

		if ((types.includes("number") || types.includes("integer")) && NUMERIC_RE.test(trimmed)) {
			const n = Number(trimmed);
			if (Number.isFinite(n) && (types.includes("number") || Number.isInteger(n))) {
				return n;
			}
		}

		return value;
	}

	if (Array.isArray(value) && (types.includes("array") || isPlainObject(schema.items))) {
		return coerceArrayItems(schema, value, depth);
	}

	if (isPlainObject(value) && (types.includes("object") || isPlainObject(schema.properties))) {
		return coerceObjectProps(schema, value, depth);
	}

	return value;
}

/**
 * Recursively coerce stringified array/object/boolean/number values inside a
 * tool input object according to its JSON Schema. Returns the original object
 * reference when no field changed.
 */
export function coerceToolInputBySchema(
	schema: Record<string, unknown> | undefined,
	input: Record<string, unknown>,
): Record<string, unknown> {
	if (!schema || !isPlainObject(input)) return input;
	return coerceObjectProps(schema, input, 0);
}

/**
 * Coerce a tool call's arguments against the schema carried in ToolDefinition[],
 * allowing runner gates to evaluate the exact normalized arguments executeTool will run.
 */
export function normalizeToolInputByDefinitions(
	tools: ReadonlyArray<{ name: string; parametersJsonSchema: Record<string, unknown> }> | (() => ReadonlyArray<{ name: string; parametersJsonSchema: Record<string, unknown> }>),
	toolName: string,
	input: Record<string, unknown>,
): Record<string, unknown> {
	if (!isPlainObject(input)) return input;
	const list = typeof tools === "function" ? tools() : tools;
	const lower = toolName.toLowerCase();
	const def = list.find((t) => t.name === toolName) ?? list.find((t) => t.name.toLowerCase() === lower);
	return def ? coerceToolInputBySchema(def.parametersJsonSchema, input) : input;
}
