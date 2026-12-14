import type { LLMProvider } from "../provider/provider.ts";
import { smallFastModel } from "../provider/index.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { isMeaningfulTasteTurn } from "./adaptive.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";
import { adaptiveRuntimeCwd } from "./adaptive-runtime-context.ts";
import { learnProductionTasteContext } from "./production-context-learning.ts";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";
import { correctionRuntimeContextAsync } from "./observer.ts";
import { adaptiveModelFromProvider } from "./provider-adapter.ts";

export interface ProductionTasteTurn {
  provider: LLMProvider;
  model?: string;
  sessionId: string;
  projectId?: string;
  cwd?: string;
  userText: string;
  home?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const contextFlights = new Map<string, Promise<void>>();

async function trustedContextCwd(input: ProductionTasteTurn): Promise<string | undefined> {
  const projectId = input.projectId?.trim();
  if (!projectId) return undefined;
  const candidate = adaptiveRuntimeCwd(input.sessionId, projectId) ?? input.cwd?.trim();
  if (!candidate) return undefined;
  try {
    // A process-local runtime entry proves this path was trusted earlier, not
    // that the filesystem identity is unchanged now. Re-attest before every
    // detached project/history scan so deleting/recreating a repo at the same
    // cwd cannot leak its history into the previous project identity.
    const runtime = await correctionRuntimeContextAsync(candidate, input.sessionId);
    return runtime.projectId === projectId ? adaptiveRuntimeCwd(input.sessionId, projectId) ?? candidate : undefined;
  } catch {
    return undefined;
  }
}

function learnContextSingleFlight(input: ProductionTasteTurn, mainModel: string, projectId: string): Promise<void> {
  // Context collection excludes the current live session and inherits that
  // turn's abort/provider state, so flights may be shared only within the same
  // session. Two tabs in the same project must not cause one tab's active native
  // transcript to be harvested as historical evidence for the other.
  const key = `${input.home ?? runtimeHome()}\0${projectId}\0${input.sessionId}`;
  const existing = contextFlights.get(key);
  if (existing) return existing;

  const flight = (async () => {
    const cwd = await trustedContextCwd(input);
    if (!cwd) return;
    await learnProductionTasteContext({
      provider: input.provider,
      model: mainModel,
      sessionId: input.sessionId,
      projectId,
      cwd,
      home: input.home,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  })().finally(() => {
    if (contextFlights.get(key) === flight) contextFlights.delete(key);
  });
  contextFlights.set(key, flight);
  return flight;
}

/**
 * Canonical production boundary for adaptive learning after a successful turn.
 * Callers deliberately do not need to understand learner/provider plumbing.
 * Never throws: taste learning is advisory and cannot change the primary turn outcome.
 */
export async function learnProductionTasteTurn(input: ProductionTasteTurn): Promise<void> {
  if (!adaptiveLearningEnabled(input.home) || !isMeaningfulTasteTurn(input.userText)) return;
  try {
    const mainModel = input.model ?? input.provider.model;
    const live = learnFromCompletedTurn(
      {
        home: input.home,
        enabled: true,
        timeoutMs: input.timeoutMs,
        model: adaptiveModelFromProvider(input.provider, smallFastModel(mainModel)),
      },
      {
        sessionId: input.sessionId,
        projectId: input.projectId,
        text: input.userText,
        signal: input.signal,
      },
    );
    const projectId = input.projectId?.trim();
    const context = projectId ? learnContextSingleFlight(input, mainModel, projectId) : Promise.resolve();
    await Promise.allSettled([live, context]);
  } catch {
    // Learning is strictly failure-isolated from the user-facing query.
  }
}
