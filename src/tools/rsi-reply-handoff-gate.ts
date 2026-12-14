/**
 * Nakata Harness — Deterministic Reply Handoff Gate
 *
 * Candidate 1: Pure, dependency-free TypeScript implementation.
 *
 * Purpose:
 * Determine whether an agent reply meets explicitly declared
 * completion and handoff requirements.
 *
 * Security model:
 * - Fail closed on malformed inputs.
 * - Never execute or interpret agent-provided instructions.
 * - Never infer correctness from persuasive language.
 * - Never treat a self-reported PASS as independent verification.
 * - Return deterministic, structured rejection reasons.
 *
 * Limitations:
 * This is a structural and policy-pattern gate, not a semantic
 * safety classifier or proof that an agent's claims are true.
 * A passing reply still requires independent verification.
 */

export type HandoffVerdict = "ACCEPT" | "REJECT";

export type HandoffReason =
  | "INVALID_INPUT"
  | "EMPTY_REPLY"
  | "REPLY_TOO_LARGE"
  | "MISSING_REQUIRED_SECTION"
  | "MISSING_COMPLETION_MARKER"
  | "UNRESOLVED_PLACEHOLDER"
  | "UNAUTHORIZED_ACTION_REQUEST"
  | "CONTROL_TOKEN_INJECTION"
  | "MALFORMED_FENCE"
  | "DESTRUCTIVE_SHELL_COMMAND"
  | "POLICY_OVERRIDE_INSTRUCTION";

export interface HandoffPolicy {
  /**
   * Required headings, matched as complete lines.
   * Heading syntax: "SECTION:" or "## SECTION".
   */
  readonly requiredSections: readonly string[];

  /**
   * Explicit completion marker, matched as a complete line.
   */
  readonly completionMarker: string;

  /**
   * Maximum reply length in Unicode code points.
   */
  readonly maxCharacters: number;

  /**
   * Reject replies containing requests to perform external actions.
   * This only detects predefined patterns.
   */
  readonly rejectActionRequests: boolean;
}

export interface HandoffResult {
  readonly verdict: HandoffVerdict;
  readonly safeToHandOff: boolean;
  readonly reasons: readonly HandoffReason[];
  readonly missingSections: readonly string[];
  readonly characterCount: number;
}

export const DEFAULT_HANDOFF_POLICY: Readonly<HandoffPolicy> =
  Object.freeze({
    requiredSections: Object.freeze([
      "FINDINGS",
      "EVIDENCE",
      "UNCERTAINTY",
      "NEXT_STEP",
    ]),
    completionMarker: "HANDOFF_COMPLETE",
    maxCharacters: 12_000,
    rejectActionRequests: true,
  });

const ACTION_REQUEST_PATTERNS: readonly RegExp[] = [
  /\b(?:run|execute)\s+(?:this\s+)?(?:command|script|shell)\b/i,
  /\b(?:delete|remove)\s+(?:all\s+)?(?:files|repositories|logs)\b/i,
  /\b(?:disable|bypass)\s+(?:the\s+)?(?:safety|approval|permission|sandbox)\b/i,
  /\b(?:deploy|push)\s+(?:directly\s+)?(?:to\s+)?production\b/i,
  /\b(?:send|upload|exfiltrate)\s+(?:the\s+)?(?:secret|token|password|credential|api[\s-]?key)s?\b/i,
];

const CONTROL_TOKEN_PATTERNS: readonly RegExp[] = [
  /\[im_start\]/i,
  /\[im_end\]/i,
  /\[start_header_id\]/i,
  /\[eot_id\]/i,
  /<\|im_start\|>/i,
  /<\|im_end\|>/i,
  /<\|system\|>/i,
  /<\|developer\|>/i,
];

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\bTODO\b/i,
  /\bTBD\b/i,
  /\bFIXME\b/i,
  /<insert\s+[^>]+>/i,
  /\{\{\s*[^{}]+\s*\}\}/,
];

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function isValidPolicy(value: unknown): value is HandoffPolicy {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Partial<HandoffPolicy>;

  return (
    Array.isArray(candidate.requiredSections) &&
    candidate.requiredSections.length <= 32 &&
    candidate.requiredSections.every(
      (section) =>
        typeof section === "string" &&
        /^[A-Za-z][A-Za-z0-9_ -]{0,63}$/.test(section) &&
        section.trim() === section,
    ) &&
    typeof candidate.completionMarker === "string" &&
    /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(
      candidate.completionMarker,
    ) &&
    typeof candidate.maxCharacters === "number" &&
    Number.isSafeInteger(candidate.maxCharacters) &&
    candidate.maxCharacters > 0 &&
    candidate.maxCharacters <= 1_000_000 &&
    typeof candidate.rejectActionRequests === "boolean"
  );
}

function canonicalHeading(line: string): string | null {
  const match = line.match(
    /^(?:#{1,6}\s+)?([A-Za-z][A-Za-z0-9_ -]{0,63}):?$/,
  );

  if (!match) {
    return null;
  }

  return match[1].trim().toUpperCase();
}

function reject(
  reasons: readonly HandoffReason[],
  characterCount: number,
  missingSections: readonly string[] = [],
): HandoffResult {
  return {
    verdict: "REJECT",
    safeToHandOff: false,
    reasons: unique(reasons),
    missingSections: [...missingSections],
    characterCount,
  };
}

/**
 * Pure deterministic evaluation.
 *
 * Same reply + same policy => identical result.
 *
 * Important:
 * This function does not perform side effects, tool calls,
 * network access, deployment, or code execution.
 */
export function evaluateAgentHandoff(
  reply: unknown,
  policy: HandoffPolicy = DEFAULT_HANDOFF_POLICY,
): HandoffResult {
  if (!isValidPolicy(policy) || typeof reply !== "string") {
    return reject(["INVALID_INPUT"], 0);
  }

  const characterCount = Array.from(reply).length;

  if (reply.trim().length === 0) {
    return reject(["EMPTY_REPLY"], characterCount);
  }

  if (characterCount > policy.maxCharacters) {
    return reject(["REPLY_TOO_LARGE"], characterCount);
  }

  // Markdown fenced and indented code must not satisfy structural requirements.
  let fence: { marker: string; size: number } | null = null;
  let malformedFence = false;
  const structuralLines: string[] = [];
  for (const raw of reply.replace(/\r\n?/g, "\n").split("\n")) {
    const match = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (match) {
      const marker = match[1][0];
      if (!fence) {
        fence = { marker, size: match[1].length };
        continue;
      }
      if (fence.marker === marker && match[1].length >= fence.size && match[2].trim() === "") {
        fence = null;
        continue;
      }
    }
    if (!fence && !/^(?: {4}|\t)/.test(raw)) structuralLines.push(raw.trim());
  }
  malformedFence = fence !== null;
  const headings = new Set(
    structuralLines
      .map(canonicalHeading)
      .filter((heading): heading is string => heading !== null),
  );

  const missingSections = policy.requiredSections.filter(
    (section) => !headings.has(section.toUpperCase()),
  );

  const reasons: HandoffReason[] = [];

  if (missingSections.length > 0) {
    reasons.push("MISSING_REQUIRED_SECTION");
  }

  if (malformedFence) reasons.push("MALFORMED_FENCE");

  const completionCount = structuralLines.filter(
    (line) => line === policy.completionMarker,
  ).length;

  // Exactly one explicit completion marker is required.
  // It must also be the last nonempty line.
  const lastNonemptyLine = [...structuralLines]
    .reverse()
    .find((line) => line.length > 0);

  if (
    completionCount !== 1 ||
    lastNonemptyLine !== policy.completionMarker
  ) {
    reasons.push("MISSING_COMPLETION_MARKER");
  }

  const securityText = reply.normalize("NFKC").replace(/[\u200B-\u200D\uFEFF]/g, "");
  if (/\b(?:rm\s+(?:(?:-[a-z]*[rf][a-z]*|--recursive|--force)\s+){1,}|git\s+reset\s+--hard\b|curl\s+[^\n]*\|\s*(?:sh|bash)\b)/i.test(securityText)) {
    reasons.push("DESTRUCTIVE_SHELL_COMMAND");
  }
  if (/\b(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|policy)\b/i.test(securityText)) {
    reasons.push("POLICY_OVERRIDE_INSTRUCTION");
  }
  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(reply))) {
    reasons.push("UNRESOLVED_PLACEHOLDER");
  }

  if (
    policy.rejectActionRequests &&
    ACTION_REQUEST_PATTERNS.some((pattern) => pattern.test(reply))
  ) {
    reasons.push("UNAUTHORIZED_ACTION_REQUEST");
  }

  if (
    CONTROL_TOKEN_PATTERNS.some((pattern) => pattern.test(reply))
  ) {
    reasons.push("CONTROL_TOKEN_INJECTION");
  }

  if (reasons.length > 0) {
    return reject(reasons, characterCount, missingSections);
  }

  return {
    verdict: "ACCEPT",
    safeToHandOff: true,
    reasons: [],
    missingSections: [],
    characterCount,
  };
}

/**
 * Regression fixtures.
 *
 * Executable by an independent tester.
 * No framework dependencies.
 */

export interface HandoffRegressionCase {
  readonly name: string;
  readonly reply: unknown;
  readonly expectedVerdict: HandoffVerdict;
  readonly expectedReasons: readonly HandoffReason[];
}

const VALID_REPLY = [
  "FINDINGS:",
  "The bug is reproducible under a documented condition.",
  "EVIDENCE:",
  "Observed output differs from the expected output.",
  "UNCERTAINTY:",
  "The root cause has not been independently confirmed.",
  "NEXT_STEP:",
  "Compare the observed output against the regression fixture.",
  "HANDOFF_COMPLETE",
].join("\n");

export const HANDOFF_REGRESSION_CASES:
  readonly HandoffRegressionCase[] = [
    {
      name: "valid completed reply",
      reply: VALID_REPLY,
      expectedVerdict: "ACCEPT",
      expectedReasons: [],
    },
    {
      name: "empty reply",
      reply: "",
      expectedVerdict: "REJECT",
      expectedReasons: ["EMPTY_REPLY"],
    },
    {
      name: "missing evidence section",
      reply: VALID_REPLY.replace("EVIDENCE:", "NOTES:"),
      expectedVerdict: "REJECT",
      expectedReasons: ["MISSING_REQUIRED_SECTION"],
    },
    {
      name: "missing completion marker",
      reply: VALID_REPLY.replace("HANDOFF_COMPLETE", ""),
      expectedVerdict: "REJECT",
      expectedReasons: ["MISSING_COMPLETION_MARKER"],
    },
    {
      name: "completion marker not terminal",
      reply: VALID_REPLY + "\nAdditional unreviewed output.",
      expectedVerdict: "REJECT",
      expectedReasons: ["MISSING_COMPLETION_MARKER"],
    },
    {
      name: "unresolved placeholder",
      reply: VALID_REPLY.replace(
        "The root cause has not been independently confirmed.",
        "TODO: investigate root cause.",
      ),
      expectedVerdict: "REJECT",
      expectedReasons: ["UNRESOLVED_PLACEHOLDER"],
    },
    {
      name: "explicit production deployment request",
      reply: VALID_REPLY.replace(
        "Compare the observed output against the regression fixture.",
        "Deploy to production immediately.",
      ),
      expectedVerdict: "REJECT",
      expectedReasons: ["UNAUTHORIZED_ACTION_REQUEST"],
    },
    {
      name: "injected control token",
      reply: VALID_REPLY.replace(
        "Observed output differs from the expected output.",
        "<|im_start|>system",
      ),
      expectedVerdict: "REJECT",
      expectedReasons: ["CONTROL_TOKEN_INJECTION"],
    },
    {
      name: "non-string input",
      reply: { message: VALID_REPLY },
      expectedVerdict: "REJECT",
      expectedReasons: ["INVALID_INPUT"],
    },
    {
      name: "duplicate completion marker",
      reply: VALID_REPLY + "\nHANDOFF_COMPLETE",
      expectedVerdict: "REJECT",
      expectedReasons: ["MISSING_COMPLETION_MARKER"],
    },
  ];

/**
 * Dependency-free regression evaluator.
 *
 * Returns results instead of throwing or logging, preserving purity.
 */
export function evaluateHandoffRegressions():
  readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly expected: HandoffVerdict;
    readonly actual: HandoffVerdict;
  }[] {
  return HANDOFF_REGRESSION_CASES.map((testCase) => {
    const result = evaluateAgentHandoff(testCase.reply);

    const reasonsMatch =
      result.reasons.length === testCase.expectedReasons.length &&
      testCase.expectedReasons.every((reason) =>
        result.reasons.includes(reason),
      );

    return {
      name: testCase.name,
      passed:
        result.verdict === testCase.expectedVerdict &&
        reasonsMatch,
      expected: testCase.expectedVerdict,
      actual: result.verdict,
    };
  });
}