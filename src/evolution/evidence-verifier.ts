import type { CompletionEvidence, VerificationCheck, WorkspaceMutation } from "./types.ts";
import { latestVerificationChecks } from "./types.ts";
import { isTestPath } from "../agent/test-tamper.ts";

/**
 * Independent, deterministic verifier for a candidate completion.
 *
 * This is deliberately separate from completion policy: it answers only
 * "what evidence is missing or contradictory?" It never decides whether to
 * retry, fail, suspend, or close a run. The completion gate owns that policy.
 */
export interface EvidenceVerification {
	complete: boolean;
	failures: string[];
	unavailable: boolean;
	passedChecks: number;
	attemptedToolCalls: number;
	successfulToolCalls: number;
	/**
	 * Success-Prioritized Reward (SPR, arXiv:2610.22192 Eq. 7):
	 *   R_SPR = S + P / (P + D'_f),  where S in {0, 1}, P >= 0, D'_f > 0.
	 * Strictly separates terminal completion (S = 1 => 1 <= R_SPR < 2) from
	 * bounded partial credit (S = 0 => 0 <= R_SPR < 1), preventing high partial
	 * check counts from masking a failed terminal gate.
	 */
	sprScore: number;
}

export const DEFAULT_SPR_DIVISOR = 4;

/**
 * Compute Success-Prioritized Reward (arXiv:2610.22192 Eq. 7).
 * Guarantees every failure scores < 1.0 and every strict success scores >= 1.0.
 */
export function computeSprScore(
	strictSuccess: boolean,
	passedChecks: number,
	familyDivisor: number = DEFAULT_SPR_DIVISOR,
): number {
	const S = strictSuccess ? 1 : 0;
	const P = Math.max(0, passedChecks);
	const D = Number.isFinite(familyDivisor) && familyDivisor > 0 ? familyDivisor : DEFAULT_SPR_DIVISOR;
	const partial = P === 0 ? 0 : P / (P + D);
	return S + partial;
}

export function movedTestPaths(mutations: readonly WorkspaceMutation[]): string[] {
	return mutations.filter((m) => m.kind !== "added" && isTestPath(m.path)).map((m) => m.path);
}

/**
 * A justification counts only when it names the file it moved and points at an
 * assertion. Anything looser lets "the suite is green" stand in for evidence.
 */
export function justifiesTestChange(justification: string | undefined, paths: readonly string[]): boolean {
	const text = justification?.trim() ?? "";
	if (text.length < 40) return false;
	if (!/expect\s*\(|\bassert\w*\s*\(|to(?:Be|Equal|Throw|Match|Contain)\b|\bit\s*\(/i.test(text)) return false;
	// Every moved test must be named independently. A partial filename inside
	// another identifier (e.g. a.test.ts in data.test.ts) is not an explicit
	// reference to that file.
	if (paths.length === 0) return false;
	const mentions = (name: string): boolean => {
		let at = text.indexOf(name);
		while (at >= 0) {
			const before = at > 0 ? text[at - 1] : "";
			const after = text[at + name.length] ?? "";
			if (!/[\w.-]/.test(before ?? "") && !/[\w.-]/.test(after)) return true;
			at = text.indexOf(name, at + 1);
		}
		return false;
	};
	return paths.every((path) => {
		const base = path.split("/").pop() ?? path;
		return mentions(path) || (base.length > 0 && mentions(base));
	});
}

export function verifyCompletionEvidence(evidence: CompletionEvidence): EvidenceVerification {
	const currentTests: VerificationCheck[] = latestVerificationChecks(evidence.tests);
	const failures: string[] = [];
	const repositoryHeadChanged = Boolean(
		evidence.repository?.initialHead &&
		evidence.repository.currentHead &&
		evidence.repository.initialHead !== evidence.repository.currentHead,
	);

	if (
		evidence.evidenceComplete &&
		evidence.expectedMutation &&
		evidence.mutations.length === 0 &&
		!repositoryHeadChanged
	) {
		failures.push("The requested workspace mutation is missing.");
	}

	for (const test of currentTests) {
		if (test.required && test.status === "failed") {
			failures.push(`Required check ${test.name} failed.`);
		}
	}

	if (evidence.claimedCompletionWithoutWork && evidence.mutations.length === 0) {
		failures.push(
			"You reported the task as done, but no file was changed and no check ran. " +
			"Actually perform the work with the appropriate tools and show the resulting state, or explain why no change was needed.",
		);
	}

	const passedChecks = currentTests.filter((test) => test.status === "passed").length;
	const hasRequiredChecks = currentTests.some((test) => test.required);
	const passedRequiredChecks = currentTests.filter((test) => test.required && test.status === "passed").length;

	// Anti-Reward-Hacking Invariant (Honest Verification, AGENTS.md Rule 0 & arXiv:2610.22192 SPR):
	// If code or script files were mutated, but NO test, build, lint, or verification
	// check was executed and passed (or required checks exist and zero required checks passed),
	// completion CANNOT be claimed without proof.
	const CODE_MUTATION_REGEX = /\.(?:[jt]sx?|mjs|cjs|py|rs|go|c|cpp|h|hpp|java|rb|php|swift|sh|bash|zsh|svelte|vue|kt|kts|scala|cs|zig|sql)$/i;
	const codeMutations = evidence.mutations.filter((m) => CODE_MUTATION_REGEX.test(m.path));
	if (
		codeMutations.length > 0 &&
		(passedChecks === 0 || (hasRequiredChecks && passedRequiredChecks === 0)) &&
		!evidence.userInputRequired
	) {
		const names = codeMutations.slice(0, 3).map((m) => m.path).join(", ");
		failures.push(
			`Code files were modified (${names}), but no test, build, lint, or verification check was executed. ` +
			"Run the project's tests or verification checks to provide concrete execution evidence before claiming completion.",
		);
	}

	// A test that moved is not evidence: the tool layer sees it, and so must this
	// one. A justification only counts when it names the file it moved and points
	// at an assertion, so a passing suite cannot be recycled as the reason.
	const movedTests = movedTestPaths(evidence.mutations);
	if (movedTests.length > 0 && !justifiesTestChange(evidence.testChangeJustification, movedTests)) {
		const names = movedTests.slice(0, 3).join(", ");
		failures.push(
			`A test file was removed or rewritten (${names}) and the completion does not justify it. ` +
				"Name the assertion that now proves the new behaviour, or restore what was weakened.",
		);
	}

	const unavailable = currentTests.some(
		(test) =>
			test.status === "inconclusive" ||
			(test.status === "not_applicable" && test.required === true),
	);
	const attemptedToolCalls = evidence.attemptedToolCallCount ?? evidence.toolCallCount ?? 0;
	const successfulToolCalls = evidence.toolCallCount ?? 0;
	const complete = failures.length === 0 && evidence.evidenceComplete && !unavailable;

	return {
		complete,
		failures,
		unavailable,
		passedChecks,
		attemptedToolCalls,
		successfulToolCalls,
		sprScore: computeSprScore(complete, passedChecks),
	};
}
