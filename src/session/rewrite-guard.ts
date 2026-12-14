import { createHash } from "node:crypto";

/**
 * Compaction is computed outside the session write lock because it can require a
 * provider call. Keep a process-local fingerprint of the durable transcript that
 * produced each compacted message array so the final rewrite can compare-and-set
 * under the short cross-process session mutex instead of overwriting newer appends.
 */
const rewriteBases = new WeakMap<object, string>();

export function sessionTranscriptFingerprint(messages: readonly unknown[]): string {
  const digest = createHash("sha256");
  digest.update(String(messages.length));
  digest.update("\0");
  for (const message of messages) {
    digest.update(JSON.stringify(message) ?? "null");
    digest.update("\0");
  }
  return digest.digest("hex");
}

export function markSessionRewriteBase<T extends object>(
  compactedMessages: T,
  baseMessages: readonly unknown[],
): T {
  rewriteBases.set(compactedMessages, sessionTranscriptFingerprint(baseMessages));
  return compactedMessages;
}

export function expectedSessionRewriteFingerprint(messages: object): string | undefined {
  return rewriteBases.get(messages);
}
