// Minimal JSON Schema (draft-07 subset) validator, shared by the workflow runtime
// (validates agent() output) and the StructuredOutput tool (validates a model's
// declared JSON before it is committed). Supports: type (object/array/string/
// number/boolean), properties, required, items, enum, minimum, maximum.
//
// Returns null when valid, or a human-readable error path string. Kept dependency-
// free and intentionally small: it is a guard for model output, not a full
// JSON Schema engine.

/** Max schema nesting depth. A model-supplied schema is untrusted; without this
 *  a deeply nested object/array schema would recurse until the stack overflows
 *  (a DoS that crashes the process). 64 is far beyond any real schema. */
const MAX_SCHEMA_DEPTH = 64;

export function validateSchema(
	value: unknown,
	schema: Record<string, unknown>,
	depth = 0,
): string | null {
	if (depth > MAX_SCHEMA_DEPTH) {
		return `schema nesting exceeds the maximum depth (${MAX_SCHEMA_DEPTH})`;
	}
	const t = schema.type;

	if (t === "object") {
		// Edge case: type says object but the value is not one. Without this the
		// function would fall through every branch and wrongly report "valid".
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			return `expected object, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`;
		}
		const obj = value as Record<string, unknown>;
		const props = schema.properties as
			| Record<string, Record<string, unknown>>
			| undefined;
		const required = (schema.required as string[]) ?? [];
		const requiredKeys = new Set(required);

		if (props) {
			for (const [key, propSchema] of Object.entries(props)) {
				if (key in obj && propSchema) {
					const err = validateSchema(obj[key], propSchema, depth + 1);
					if (err) return `${key}: ${err}`;
				} else if (requiredKeys.has(key)) {
					return `missing required property: ${key}`;
				}
			}
		}
		// Required keys with no matching entry in `properties` are still enforced.
		for (const key of required) {
			if (!(key in obj)) return `missing required property: ${key}`;
		}
		return null;
	}

	if (t === "array") {
		// Edge case: type says array but the value is not one.
		if (!Array.isArray(value)) return `expected array, got ${typeof value}`;
		const itemSchema = schema.items as Record<string, unknown> | undefined;
		if (itemSchema) {
			for (let i = 0; i < value.length; i++) {
				const err = validateSchema(value[i], itemSchema, depth + 1);
				if (err) return `[${i}]: ${err}`;
			}
		}
		return null;
	}

	if (t === "string" && typeof value !== "string")
		return `expected string, got ${typeof value}`;
	if (t === "number" && typeof value !== "number")
		return `expected number, got ${typeof value}`;
	if (t === "boolean" && typeof value !== "boolean")
		return `expected boolean, got ${typeof value}`;

	// Enum check.
	const en = schema.enum as unknown[] | undefined;
	if (en && !en.includes(value)) return `value not in enum: ${JSON.stringify(en)}`;

	// Numeric bounds.
	if (
		typeof schema.minimum === "number" &&
		typeof value === "number" &&
		value < schema.minimum
	) {
		return `value ${value} < minimum ${schema.minimum}`;
	}
	if (
		typeof schema.maximum === "number" &&
		typeof value === "number" &&
		value > schema.maximum
	) {
		return `value ${value} > maximum ${schema.maximum}`;
	}

	return null;
}
