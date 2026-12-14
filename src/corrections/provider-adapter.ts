import { detectProviderType } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { AdaptiveTasteModel } from "./adaptive-runtime.ts";

const SOURCES = ["live_conversation", "git_history", "historical_session", "imported_session"] as const;
const MAX_ADAPTIVE_PROVIDER_INPUT_CHARS = 64 * 1024;
const MAX_ADAPTIVE_PROVIDER_OUTPUT_CHARS = 64 * 1024;
type LearnerSource = (typeof SOURCES)[number];

function systemPrompt(source: LearnerSource): string {
 return `You are a conservative preference-learning classifier. Infer only durable user coding/workflow preferences supported by the supplied evidence. Return ONLY a JSON array. Each item: statement, category (coding_style|verification|architecture|refactoring|dependency|error_handling|naming|documentation|workflow), scope (project|personal), confidence 0..1, source ${source}, references [{source,ref}], supportingEvidence [short strings], conflictingEvidence [short strings], optional projectId, observedAt number, learnerVersion "1", schemaVersion 1. Every source and references[].source MUST be exactly ${source}. Do not infer secrets, paths, identities, transient task instructions, or one-off requests. If evidence is weak return [].`;
}

/**
 * A provider instance is already bound to one endpoint/credential family. A
 * utility-model override may select a cheaper sibling on that same provider,
 * but must never send a foreign model slug to the current endpoint. Cross-
 * provider utility routing needs a separately constructed provider and is not
 * safe to infer from an existing LLMProvider instance.
 */
export function adaptiveModelForProvider(provider: LLMProvider, requestedModel: string): string {
 const requested = requestedModel.trim();
 if (!requested || requested === provider.model) return provider.model;
 // OpenAI-compatible providers (Evren, Ollama, etc.) share the runtime
 // `provider.type="openai"`, so that protocol type is not always the credential
 // family. The bound model id retains the authoritative namespace; compare the
 // requested model against that family first, then fall back to the protocol
 // type for ordinary native providers.
 const boundFamily = detectProviderType(provider.model);
 const requestedFamily = detectProviderType(requested);
 return requestedFamily === boundFamily || requestedFamily === provider.type
  ? requested
  : provider.model;
}

export function adaptiveModelFromProvider(provider: LLMProvider, model = provider.model): AdaptiveTasteModel {
 const routedModel = adaptiveModelForProvider(provider, model);
 return { async infer(input) {
  if (!SOURCES.includes(input.source as LearnerSource)) {
   throw new Error("adaptive learner source is invalid");
  }
  if (typeof input.text !== "string") {
   throw new Error("adaptive learner input must be text");
  }
  const source = input.source as LearnerSource;
  // Runtime callers already send much smaller bounded batches, but the adapter is
  // also a public boundary. A direct/custom caller must not bypass those limits
  // and push an arbitrarily large transcript into the provider request.
  if (input.text.length > MAX_ADAPTIVE_PROVIDER_INPUT_CHARS) {
   throw new Error("adaptive learner input is too large");
  }
  const text: unknown = await provider.completeSync({ model: routedModel, systemPrompt: systemPrompt(source), messages: [{ type: "user", content: input.text }], tools: [], maxTokens: 1200, temperature: 0, signal: input.signal });
  if (typeof text !== "string") {
   throw new Error("adaptive learner returned non-text output");
  }
  // maxTokens is a provider request hint, not a local memory guarantee. A buggy
  // custom provider can ignore it and return an arbitrarily large string. Reject
  // before trim/regex/JSON.parse create additional copies or CPU work; callers
  // treat the thrown error as retryable and therefore do not checkpoint evidence.
  if (text.length > MAX_ADAPTIVE_PROVIDER_OUTPUT_CHARS) {
   throw new Error("adaptive learner response is too large");
  }
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
   parsed = JSON.parse(trimmed);
  } catch {
   // Invalid transport/model output is retryable evidence-processing failure,
   // not a semantic "no durable preferences" result. Throw so project/session
   // runtimes do NOT checkpoint the source batch and can retry it later.
   throw new Error("adaptive learner returned invalid JSON");
  }
  if (!Array.isArray(parsed)) {
   throw new Error("adaptive learner returned non-array JSON");
  }
  return parsed;
 } };
}
