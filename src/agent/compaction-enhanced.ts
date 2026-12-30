// Enhanced compaction with anchored summaries.
//
// Anchored summary: instead of regenerating the summary from scratch,
// the summariser receives the PREVIOUS summary and updates it with new
// information. This preserves context that would otherwise be lost.
//
// Usage:
//   import { compactAnchored } from "./compaction-enhanced.ts";
//   const result = await compactAnchored(messages, provider, model, {
//     previousSummary: "Previous summary text...",
//   });

import type { LLMProvider } from "../provider/provider.ts";
import { markSessionRewriteBase } from "../session/rewrite-guard.ts";
import type { ConversationMessage } from "../types/core.ts";
import { createTaskRuleArchive, recentUserTurns, type TaskConstraintRule } from "./task-intent.ts";
import { prepareSummaryInput, trimToolOutputs, sanitizeToolPairs, summarizeWithModelFallback } from "./compaction.ts";
import {
	type WorkState,
	extractWorkStateUpdate,
	renderWorkStateCompact,
	stripWorkStateBlock,
	workStatePromptBlock,
} from "./workstate.ts";

const DEFAULT_MAX_TOOL_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AnchoredCompactOptions {
  signal?: AbortSignal;
  /** Trusted local PreCompact hook guidance; bounded at the model boundary. */
  customInstructions?: string;
  /** Maximum chars per tool_result to retain. Default: 2000. */
  maxToolOutputChars?: number;
  /** Number of most-recent messages to keep verbatim. Default: 6. */
  keepRecent?: number;
  /** Previous summary to anchor on. If provided, the summariser updates it. */
  previousSummary?: string;
  /** Whether to preserve the first user message. Default: true. */
  preserveFirstUserMessage?: boolean;
  /** Max input tokens allowed for the Tier-1 summarizer call (default: adaptive <= 72k). */
  summaryBudgetTokens?: number;
  /** Per-attempt timeout for the Tier-1 summarizer call in milliseconds (default: 60s). */
  timeoutMs?: number;
  /**
   * Persisted project work state. When set, the summariser receives it as a
   * starting point and is asked to emit a refreshed copy; the conversation
   * stays authoritative.
   */
  workState?: WorkState;
  /** Best-effort callback after a valid work-state refresh. */
  onWorkStateUpdate?: (state: WorkState) => void;
  /** Persistent session/archived Cyrene task constraints to preserve verbatim across compaction. */
  taskRules?: TaskConstraintRule;
}

// ---------------------------------------------------------------------------
// Anchored summary prompt
// ---------------------------------------------------------------------------

const ANCHORED_SUMMARY_PROMPT = `Your task is to UPDATE an existing summary with new information from the conversation.

You will receive:
1. The PREVIOUS summary (which you should use as a base)
2. NEW messages that occurred after the previous summary

Update the previous summary by:
- Keeping all important context from the previous summary
- Adding new information from the new messages
- Removing any information that is no longer relevant
- Maintaining the same structure and sections

Previous summary:
<previous_summary>
{{PREVIOUS_SUMMARY}}
</previous_summary>

New messages to integrate:
<new_messages>
{{NEW_MESSAGES}}
</new_messages>

Structure your output as:
<analysis>
[Your analysis of what changed]
</analysis>

<summary>
[Updated summary]
</summary>

CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your entire response must be plain text.`;

const FRESH_SUMMARY_PROMPT = `Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.
This summary should be thorough in capturing technical details, code patterns, and architectural decisions that would be essential for continuing development work without losing context.

Your summary should include the following sections:

1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail
2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.
3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created.
4. Problem Solving: Document problems solved and any ongoing troubleshooting efforts.
5. Pending Tasks: Outline any pending tasks that you have explicitly been asked to work on.
6. Current Work: Describe in detail precisely what was being worked on immediately before this summary request.
7. Next Step: List the next step directly in line with the most recent work.

Structure your output as:
<analysis>
[Your analysis of the conversation]
</analysis>

<summary>
[Your detailed summary following the sections above]
</summary>

CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your entire response must be plain text.`;

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

function formatSummary(raw: string): string {
  let s = raw.replace(/<analysis>[\s\S]*?<\/analysis>/, "");
  const match = s.match(/<summary>([\s\S]*?)<\/summary>/);
  if (match) {
    const inner = match[1] ?? "";
    s = s.replace(
      /<summary>[\s\S]*?<\/summary>/,
      `Summary:\n${inner.trim()}`,
    );
  } else if (s.includes("<summary>")) {
    s = s.replace(/<summary>/, "Summary:\n");
  }
  s = s.replace(/\n\n+/g, "\n\n");
  return s.trim();
}

/** Internal system turns are part of the immutable prompt-cache prefix. */
function isInternalSystem(message: ConversationMessage): boolean {
  return message.type === "system" &&
    Boolean((message as { internalSystem?: boolean }).internalSystem);
}

/** Keep both the opening and diagnostic end of long observations. */
function anchoredMessageExcerpt(message: ConversationMessage): string {
  const content = message.content;
  if (content.length <= 500) return content;
  const diagnostic = content.split(/\r?\n/).find((line) =>
    /\bFAIL(?:ED)?\b|\b(?:AssertionError|TypeError|ReferenceError|Error):|error TS\d+|exit code [1-9]\d*|panic:/i.test(line)
  );
  return [
    content.slice(0, 300),
    "…[excerpt]…",
    ...(diagnostic ? [diagnostic.slice(0, 180), "…[excerpt]…"] : []),
    content.slice(-400),
  ].join("\n");
}

function withRewriteBase<T extends { messages: ConversationMessage[] }>(
  base: ConversationMessage[],
  result: T,
): T {
  markSessionRewriteBase(result.messages, base);
  return result;
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

export async function compactAnchored(
  messages: ConversationMessage[],
  provider: LLMProvider,
  model: string,
  opts?: AnchoredCompactOptions,
): Promise<{
  messages: ConversationMessage[];
  summary: string;
  workStateUpdate?: WorkState;
}> {
  opts?.signal?.throwIfAborted();
  const keepRecent = Math.max(1, opts?.keepRecent ?? 6);
  const maxToolChars = opts?.maxToolOutputChars ?? DEFAULT_MAX_TOOL_CHARS;
  const preserveFirst = opts?.preserveFirstUserMessage ?? true;

  if (messages.length === 0) {
    return withRewriteBase(messages, { messages, summary: "" });
  }

  if (messages.length <= keepRecent) {
    return withRewriteBase(messages, {
      messages: trimToolOutputs(messages, maxToolChars),
      summary: opts?.previousSummary ?? "",
    });
  }

  // Split into OLD and RECENT
  let splitAt = messages.length - keepRecent;
  while (splitAt < messages.length && messages[splitAt]?.type === "tool_result") {
    splitAt++;
  }

  let oldMessages = messages.slice(0, splitAt);
  const recentMessages = messages.slice(splitAt);

  // Trim recent messages
  const trimmedRecent = trimToolOutputs(recentMessages, maxToolChars);

  // Keep the immutable cache prefix out of the summary, even when the
  // first user message itself is not preserved.
  const firstUserIndex = oldMessages.findIndex((message) => message.type === "user");
  const firstNonInternal = oldMessages.findIndex((message) => !isInternalSystem(message));
  const prefixLimit = firstUserIndex >= 0
    ? firstUserIndex
    : firstNonInternal >= 0 ? firstNonInternal : oldMessages.length;
  const preservedLeadingSystem = oldMessages.slice(0, prefixLimit).filter(isInternalSystem);
  const preserved = preserveFirst && firstUserIndex >= 0
    ? oldMessages[firstUserIndex]!
    : null;
  oldMessages = oldMessages.filter((message, index) =>
    !(index < prefixLimit && isInternalSystem(message)) &&
    !(preserveFirst && index === firstUserIndex)
  );

  if (oldMessages.length === 0) {
    return withRewriteBase(messages, {
      messages: [...preservedLeadingSystem, ...(preserved ? [preserved] : []), ...trimmedRecent],
      summary: opts?.previousSummary ?? "",
    });
  }

  // Bound observations before either summary prompt construction or provider input.
  oldMessages = trimToolOutputs(oldMessages, maxToolChars);

  // Build summary prompt
  const previousSummary = opts?.previousSummary;
  let prompt: string;
  let systemPrompt: string;

  if (previousSummary) {
    // Anchored: update existing summary
    const newMessagesText = oldMessages
      .map((m) => `[${m.type}]: ${anchoredMessageExcerpt(m)}`)
      .join("\n");

    prompt = ANCHORED_SUMMARY_PROMPT
      .replace("{{PREVIOUS_SUMMARY}}", previousSummary)
      .replace("{{NEW_MESSAGES}}", newMessagesText);
    systemPrompt = "You are a helpful AI assistant that updates conversation summaries.";
  } else {
    // Fresh summary
    prompt = FRESH_SUMMARY_PROMPT;
    systemPrompt = "You are a helpful AI assistant tasked with summarizing conversations.";
  }

  if (opts?.workState) {
    prompt = `${prompt}\n\n${workStatePromptBlock(opts.workState)}`;
  }
  if (opts?.customInstructions?.trim()) {
    prompt += `\n\nAdditional summary guidance:\n${opts.customInstructions.trim().slice(0, 16_000)}`;
  }

  const summaryRequest: ConversationMessage = { type: "user", content: prompt };
  const summaryInput = prepareSummaryInput(oldMessages, summaryRequest, {
    summaryBudgetTokens: opts?.summaryBudgetTokens,
    model,
  });

  let rawSummary: string;
  try {
    rawSummary = await summarizeWithModelFallback(
      provider,
      model,
      systemPrompt,
      summaryInput,
      4096,
      opts?.signal,
      { timeoutMs: opts?.timeoutMs },
    );
  } catch (err) {
    opts?.signal?.throwIfAborted();
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Anchored compaction summary call failed: ${reason}`);
  }

  opts?.signal?.throwIfAborted();
  if (!rawSummary.trim()) {
    throw new Error("Anchored compaction summary call returned empty text.");
  }

  const formattedSummary = formatSummary(rawSummary);
  const workStateUpdate = opts?.workState
    ? extractWorkStateUpdate(rawSummary, opts.workState)
    : null;
  const cleanSummary = opts?.workState
    ? stripWorkStateBlock(formattedSummary)
    : formattedSummary;
  if (workStateUpdate && opts?.onWorkStateUpdate) {
    try {
      opts.onWorkStateUpdate(workStateUpdate);
    } catch {
      /* Best-effort persistence, consistent with compact(). */
    }
  }
  const stateBlock = workStateUpdate
    ? renderWorkStateCompact(workStateUpdate)
    : "";

  // Build result (preserve full Cyrene task constraints verbatim regardless of summary slot cap)
  const ruleArchive = createTaskRuleArchive(opts?.taskRules);
  ruleArchive.applyMessages(messages);
  const preservedConstraintBlock = ruleArchive.renderSummaryBlock();
  const summaryMessage: ConversationMessage = {
    type: "system",
    content:
      `[Earlier conversation summary]\n${cleanSummary}` +
      (stateBlock ? `\n\n[Work state, refreshed]\n${stateBlock}` : "") +
      (preservedConstraintBlock ? `\n\n${preservedConstraintBlock}` : ""),
  };

  const keep = recentUserTurns(messages);
  const result = [
    ...preservedLeadingSystem,
    ...(preserved ? [preserved] : []),
    ...oldMessages.filter(m => keep.has(m) && (preserveFirst || m !== messages[firstUserIndex])),
    summaryMessage,
    ...trimmedRecent,
  ];

  return withRewriteBase(messages, {
    messages: sanitizeToolPairs(result),
    summary: cleanSummary,
    workStateUpdate: workStateUpdate ?? undefined,
  });
}
