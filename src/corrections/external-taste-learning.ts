import { listExternalSessions, type ExternalSource } from "../session/external-import.ts";
import { observeCorrectionPrompt } from "./observer.ts";

const MAX_EXTERNAL_OBSERVER_INPUT_CHARS = 4 * 1024;

export interface ExternalTasteLearningDeps {
  listExternalSessions: typeof listExternalSessions;
  observeCorrectionPrompt: typeof observeCorrectionPrompt;
}

const defaultDeps: ExternalTasteLearningDeps = { listExternalSessions, observeCorrectionPrompt };

/**
 * Manual `/taste learn @source` stays local/deterministic, but foreign transcript
 * records can be tens of MiB. The observer accepts only short durable preference
 * grammar, so skip absurd raw user records before trim/regex work. This does not
 * change external transcript import/resume fidelity; it only bounds taste mining.
 */
export function learnExternalTasteBounded(
  source: ExternalSource,
  cwd: string,
  externalHome?: string,
  storeHome?: string,
  deps: ExternalTasteLearningDeps = defaultDeps,
): { sessions: number; messages: number; evidence: number; promoted: number } {
  const summary = { sessions: 0, messages: 0, evidence: 0, promoted: 0 };
  for (const session of deps.listExternalSessions(source, externalHome)) {
    summary.sessions += 1;
    for (const message of session.messages) {
      if (message.role !== "user" || !message.content || message.content.length > MAX_EXTERNAL_OBSERVER_INPUT_CHARS || !message.content.trim()) continue;
      summary.messages += 1;
      const notice = deps.observeCorrectionPrompt({
        ...(storeHome ? { home: storeHome } : {}),
        text: message.content,
        cwd,
        sessionId: `${source}:${session.id}`,
      });
      if (!notice) continue;
      summary.evidence += 1;
      if (notice.kind === "learned") summary.promoted += 1;
    }
  }
  return summary;
}
