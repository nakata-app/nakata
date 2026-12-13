import { describe, expect, test } from "bun:test";
import { compileInstruction } from "./compiler.ts";
import { emptyDelta, extractJson, overlayPartial } from "./interpreter.ts";
import { matchPatterns } from "./patterns.ts";
import { reduce, reduceFirst } from "./reducer.ts";
import { newTaskState } from "./state.ts";
import type { SemanticDelta, Tagged, TaskState } from "./types.ts";

const failed = (id: string, value: string): Tagged => ({
	id,
	value,
	source: "user",
	createdAt: "2026-01-01T00:00:00Z",
	sinceVersion: 1,
	confidence: 1,
	persistence: "task",
});

function delta(message: string, partial: Partial<SemanticDelta> = {}): SemanticDelta {
	return { ...emptyDelta(message), ...partial, confidence: 1 };
}

function fromPatterns(message: string): SemanticDelta {
	return overlayPartial(delta(message), matchPatterns(message).partial);
}

function active(values: Tagged[]): string[] {
	return values.filter((v) => v.supersededBy == null).map((v) => v.value);
}

function compiledHistory(state: TaskState, message: string, iterationTypes: SemanticDelta["iterationTypes"] = []): string[] {
	const output = compileInstruction({
		rawUserInput: message,
		taskState: state,
		delta: delta(message, { iterationTypes }),
	}).text;
	const section = output.split("RELEVANT HISTORY\n")[1]?.split("\n\n")[0] ?? "";
	return section.split("\n").filter((line) => line.startsWith("- ") && !line.startsWith("- Do not repeat"));
}

describe("GEN-037 / Multi-Turn Failed-Approach Retention", () => {
	test("continuation, retry and bilingual/compound queries (5/5)", () => {
		const state = newTaskState("Fix authentication sessions");
		const refresh = "add a retry around refreshToken() in src/auth/session.ts";
		const sqlite = "use raw SQL in SQLiteStore for JWT validation";
		state.failedApproaches = [failed("f1", refresh), failed("f2", sqlite)];

		const alternative = compiledHistory(state, "olmadı başka şekilde çöz", ["ALTERNATIVE_APPROACH"]);
		expect(alternative).toContain("- " + refresh);
		expect(alternative).toContain("- " + sqlite);

		const continuation = compiledHistory(state, "devam et", ["CONTINUE"]);
		expect(continuation).toContain("- " + refresh);
		expect(continuation).toContain("- " + sqlite);

		const refreshHistory = compiledHistory(state, "refresh token hatasını düzelt");
		expect(refreshHistory[0]).toBe("- " + refresh);

		const sqliteHistory = compiledHistory(state, "SQLite store sorgusunu düzelt");
		expect(sqliteHistory[0]).toBe("- " + sqlite);

		const jwtHistory = compiledHistory(state, "jwt doğrulamasını kontrol et");
		expect(jwtHistory[0]).toBe("- " + sqlite);
		console.log("GEN-037 failed-approach retention: 5/5 = 100%");
	});

	test("active-only fallback, bounded to three, newest first", () => {
		const state = newTaskState("Unrelated goal");
		state.failedApproaches = [
			failed("old", "first failed approach"),
			{ ...failed("retired", "retired failed approach"), supersededBy: "m2" },
			failed("recent", "second failed approach"),
			failed("newest", "third failed approach"),
			failed("latest", "fourth failed approach"),
		];
		const history = compiledHistory(state, "devam et", ["CONTINUE"]);
		expect(history).toHaveLength(3);
		expect(history).toEqual([
			"- fourth failed approach",
			"- third failed approach",
			"- second failed approach",
		]);
	});
});

describe("GEN-037 / Semantic Constraint Override & Scope Reconciliation", () => {
	test("category-targeted overrides, protected unrelated rule, preferences (6/6)", () => {
		const withConstraint = (value: string) => reduceFirst(delta("initial", {
			addConstraints: [{ text: value, persistence: "persistent", confidence: 1 }],
		}), "m1").state;
		const override = (s: TaskState, text: string) => reduce(s, fromPatterns(text), "m2").state;

		const uiTr = override(withConstraint("Do not modify the UI"), "artık ui değiştirebilirsin");
		expect(active(uiTr.constraints)).not.toContain("Do not modify the UI");
		expect(uiTr.constraints[0]?.supersededBy).toBe("m2");

		const uiEn = override(withConstraint("Do not modify the UI"), "now you can modify the ui");
		expect(active(uiEn.constraints)).not.toContain("Do not modify the UI");

		const schema = override(withConstraint("Do not modify the database schema"), "gerekirse schema değiştirebilirsin");
		expect(active(schema.constraints)).not.toContain("Do not modify the database schema");

		const commit = override(withConstraint("Do not commit"), "artık commit edebilirsin");
		expect(active(commit.constraints)).not.toContain("Do not commit");

		const initialFile = reduceFirst(fromPatterns("don't touch src/auth.ts"), "m1").state;
		expect(active(initialFile.constraints)).toContain("Do not modify src/auth.ts");
		expect(initialFile.scope?.outOfScope).toContain("src/auth.ts");
		const allowedFile = override(initialFile, "now you may edit src/auth.ts");
		expect(active(allowedFile.constraints)).not.toContain("Do not modify src/auth.ts");
		expect(allowedFile.scope?.outOfScope).not.toContain("src/auth.ts");
		expect(allowedFile.constraints.find((c) => c.value === "Do not modify src/auth.ts")?.supersededBy).toBe("m2");

		const retained = reduce(withConstraint("Do not modify the UI"), delta("gerekirse zod ekleyebilirsin", {
			iterationTypes: ["REMOVE_CONSTRAINT"],
			removeConstraints: ["gerekirse zod ekleyebilirsin"],
			addPreferences: [{ text: "Prefer compact code", persistence: "session", confidence: 0.9 }],
		}), "m2").state;
		expect(active(retained.constraints)).toContain("Do not modify the UI");
		expect(active(retained.constraints)).toContain("Prefer compact code");
		expect(active(retained.preferences)).toContain("Prefer compact code");
		console.log("GEN-037 semantic override/scope: 6/6 = 100% (0 unrelated UI overrides)");
	});

	test("Turkish dosyasına and explicit in/out-of-scope transitions", () => {
		const original = reduceFirst(fromPatterns("src/auth.ts dosyasına dokunma"), "m1").state;
		expect(active(original.constraints)).toContain("Do not modify src/auth.ts");
		expect(original.scope?.outOfScope).toContain("src/auth.ts");
		const allowed = reduce(original, delta("allow path", {
			scopeInScope: ["src/auth.ts"],
		}), "m2").state;
		expect(allowed.scope?.inScope).toContain("src/auth.ts");
		expect(allowed.scope?.outOfScope).not.toContain("src/auth.ts");
		expect(active(allowed.constraints)).not.toContain("Do not modify src/auth.ts");
		const excluded = reduce(allowed, delta("exclude path", {
			scopeOutOfScope: ["src/auth.ts"],
		}), "m3").state;
		expect(excluded.scope?.inScope).not.toContain("src/auth.ts");
		expect(excluded.scope?.outOfScope).toContain("src/auth.ts");
	});

	test("concept permission never lifts a file with a similar name", () => {
		const restricted = reduceFirst(delta("initial", {
			addConstraints: [{ text: "Do not modify src/schema.ts", persistence: "persistent", confidence: 1 }],
			scopeOutOfScope: ["src/schema.ts"],
		}), "m1").state;
		const change = reduce(restricted, fromPatterns("gerekirse schema değiştirebilirsin"), "m2").state;
		expect(active(change.constraints)).toContain("Do not modify src/schema.ts");
		expect(change.scope?.outOfScope).toContain("src/schema.ts");
	});

	test("pattern exclusions do not manufacture generic constraints for pronouns or canonical families", () => {
		for (const input of ["don't touch it", "don't touch the ui", "ui'a dokunma", "don't touch generated"]) {
			const matched = matchPatterns(input);
			expect(matched.partial.addConstraints?.some((c) => /^Do not modify (it|the|ui|generated)$/.test(c.text)) ?? false).toBe(false);
		}
	});
});

describe("GEN-037 / Balanced JSON & Overlay", () => {
	test("balanced-brace extraction and complete partial recall (4/4)", () => {
		const text = 'Note for {user}: {"iteration_types":["REFINE"],"current_instruction":"narrow scope","confidence":0.85} — applied to {context}';
		const parsed = extractJson(text) as Record<string, unknown>;
		expect(parsed.current_instruction).toBe("narrow scope");
		expect(parsed.confidence).toBe(0.85);

		const escaped = 'Note {user}: {"nested":{"message":"brace } and quote \\" text"},"valid":true} {context}';
		const object = extractJson(escaped) as { nested: { message: string }; valid: boolean };
		expect(object.valid).toBe(true);
		expect(object.nested.message).toContain("brace }");

		const base = delta("base", {
			addPreferences: [{ text: "prefer small diffs", persistence: "session", confidence: 0.8 }],
			addNonGoals: ["avoid existing behavior changes"],
		});
		const over = overlayPartial(base, {
			addPreferences: [
				{ text: "prefer small diffs", persistence: "persistent", confidence: 1 },
				{ text: "prefer explicit errors", persistence: "task", confidence: 1 },
			],
			addNonGoals: ["avoid existing behavior changes", "do not add UI"],
		});
		expect(over.addPreferences).toHaveLength(2);
		expect(over.addPreferences[0]?.confidence).toBe(1);
		expect(over.addNonGoals).toEqual(["avoid existing behavior changes", "do not add UI"]);

		const merged = overlayPartial(delta("scope", {
			scopeInScope: ["src/a.ts"],
			uncertainties: ["verify baseline"],
		}), {
			scopeInScope: ["src/b.ts"],
			uncertainties: ["confirm tests"],
		});
		expect(merged.scopeInScope).toEqual(["src/a.ts", "src/b.ts"]);
		expect(merged.uncertainties).toEqual(["verify baseline", "confirm tests"]);
		console.log("GEN-037 balanced JSON + partial overlay: 4/4 = 100%");
	});

	test("rejects array, ignores braces within strings, rejects malformed objects", () => {
		expect(extractJson("[1,2]")).toBeNull();
		expect(extractJson('{"note":"{user} and \\"quoted\\"","ok":true}')).toEqual({
			note: '{user} and "quoted"',
			ok: true,
		});
		expect(extractJson("a {bad} and {also bad}")).toBeNull();
	});
});
