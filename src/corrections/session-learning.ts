import { createHash } from "node:crypto";
import type { ConversationMessage } from "../types/core.ts";
import { adaptiveCursorProcessed, setAdaptiveCursors } from "./adaptive-cursor.ts";
import { sanitizeAdaptiveLearnerText } from "./adaptive-sanitization.ts";

export type SessionLearningSource = "historical_session" | "imported_session";
export interface SessionLearningInput { id: string; text: string; source: SessionLearningSource; projectId?: string }
interface SessionLearningCheckpoint { identity: string; cursor: string }
interface PreparedSessionLearningInput extends SessionLearningCheckpoint { text: string }
export interface SessionLearningBatch {
  cursor: string;
  source: SessionLearningSource;
  text: string;
  sessionCount: number;
  checkpoints: SessionLearningCheckpoint[];
}

export const MAX_SESSIONS_PER_BATCH = 20;
const MAX_BATCH_CHARS = 24_000;
const MAX_SESSION_CHARS = 6_000;
const MAX_RAW_USER_MESSAGE_CHARS = 64_000;

function opaqueSessionRef(source: SessionLearningSource, id: string): string {
  return createHash("sha256").update(`${source}\0${id}`).digest("hex").slice(0, 16);
}

function checkpointIdentity(identity: string, source: SessionLearningSource, sessionId: string): string {
  return `${identity}\0${source}\0${sessionId}`;
}

const HAS_NON_WHITESPACE = /\S/;
const preparedSessionCache = new WeakMap<SessionLearningInput, { rawText: string; prepared?: { text: string; cursor: string } }>();

function prepareSessionLearningInput(identity: string, session: SessionLearningInput): PreparedSessionLearningInput | undefined {
  let cached = preparedSessionCache.get(session);
  if (!cached || cached.rawText !== session.text) {
    const text = sanitizeAdaptiveLearnerText(session.text).slice(-MAX_SESSION_CHARS);
    cached = HAS_NON_WHITESPACE.test(text)
      ? { rawText: session.text, prepared: { text, cursor: createHash("sha256").update(text).digest("hex") } }
      : { rawText: session.text };
    preparedSessionCache.set(session, cached);
  }
  if (!cached.prepared) return undefined;
  return {
    text: cached.prepared.text,
    identity: checkpointIdentity(identity, session.source, session.id),
    cursor: cached.prepared.cursor,
  };
}

function boundedUserText(messages: ConversationMessage[]): string {
  const parts: string[] = [];
  let remaining = MAX_SESSION_CHARS;

  // The provider ultimately sees only the session tail. Build that tail directly
  // from newest user messages instead of sanitizing/joining an arbitrarily large
  // 200-message transcript and slicing it afterwards. Oversized single messages
  // fail closed rather than being raw-sliced, because cutting before sanitization
  // can detach a secret value from the credential label that made it detectable.
  // Persisted history is untrusted at this boundary: older/corrupt stores can
  // contain a `user` record whose content is not a string. Skip that record
  // rather than letting one malformed row wedge the entire rotating discovery
  // window on every later adaptive-learning turn.
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "user" || typeof message.content !== "string" || message.content.length > MAX_RAW_USER_MESSAGE_CHARS) continue;
    const text = sanitizeAdaptiveLearnerText(message.content).trim();
    if (!text) continue;

    const separatorCost = parts.length ? 2 : 0;
    if (remaining <= separatorCost) break;
    const available = remaining - separatorCost;
    const fragment = text.length > available ? text.slice(-available) : text;
    if (!fragment.trim()) continue;
    parts.push(fragment);
    remaining -= fragment.length + separatorCost;
  }

  return parts.reverse().join("\n\n");
}

/**
 * Production boundary for historical/imported learning. Only text authored by
 * the user may cross into adaptive inference; system, assistant, tool output,
 * thinking, tool calls, and image payloads are deliberately ignored. Credential
 * shapes and generic secret-assignment lines are removed before inference.
 */
export function sessionLearningInputFromMessages(
  id: string,
  source: SessionLearningSource,
  messages: ConversationMessage[],
  projectId?: string,
): SessionLearningInput | null {
  const text = boundedUserText(messages);
  if (!text) return null;
  return { id, source, text, ...(projectId?.trim() ? { projectId: projectId.trim() } : {}) };
}

/** Cheap replay predicate shared by production discovery and the batch builder. */
export function sessionLearningInputProcessed(identity: string, session: SessionLearningInput, home?: string): boolean {
  const prepared = prepareSessionLearningInput(identity, session);
  return !prepared || adaptiveCursorProcessed(session.source, prepared.identity, prepared.cursor, home);
}

export function buildSessionLearningBatch(identity: string, sessions: SessionLearningInput[], home?: string): SessionLearningBatch | null {
  let source: SessionLearningSource | undefined;
  for (const session of sessions) {
    if (!HAS_NON_WHITESPACE.test(session.text)) continue;
    if (source === undefined) source = session.source;
    else if (session.source !== source) return null;
  }
  if (source === undefined) return null;

  let budget = MAX_BATCH_CHARS;
  let unprocessedSeen = 0;
  const parts: string[] = [];
  const checkpoints: SessionLearningCheckpoint[] = [];
  for (const session of sessions) {
    if (!HAS_NON_WHITESPACE.test(session.text)) continue;
    const prepared = prepareSessionLearningInput(identity, session);
    if (!prepared) continue;
    if (adaptiveCursorProcessed(source, prepared.identity, prepared.cursor, home)) continue;

    // The cap applies to UNPROCESSED sessions, not the first N input rows. If
    // already-checkpointed rows consumed this window, a backlog beyond row 20
    // could otherwise starve forever on every later run.
    if (unprocessedSeen >= MAX_SESSIONS_PER_BATCH) break;
    unprocessedSeen += 1;

    // Never checkpoint a partially sampled session. When this batch fills, the
    // remaining unprocessed sessions stay eligible for the next production turn.
    if (prepared.text.length > budget) break;
    budget -= prepared.text.length;
    parts.push(`[${session.source}:${opaqueSessionRef(session.source, session.id)}]\n${prepared.text}`);
    checkpoints.push({ identity: prepared.identity, cursor: prepared.cursor });
  }
  if (!parts.length) return null;

  const cursor = createHash("sha256")
    .update(checkpoints.map((checkpoint) => `${checkpoint.identity}:${checkpoint.cursor}`).join("\0"))
    .digest("hex");
  return { cursor, source, text: parts.join("\n\n---\n\n"), sessionCount: parts.length, checkpoints };
}

export function markSessionLearningBatch(identity: string, batch: SessionLearningBatch, home?: string): void {
  // Mark only sessions whose provider-visible text was actually included. Apply
  // all per-session checkpoints plus the aggregate diagnostic cursor in one
  // locked read-modify-write so a crash cannot leave a partially marked batch.
  setAdaptiveCursors([
    ...batch.checkpoints.map((checkpoint) => ({ source: batch.source, identity: checkpoint.identity, cursor: checkpoint.cursor })),
    { source: batch.source, identity, cursor: batch.cursor },
  ], home);
}
