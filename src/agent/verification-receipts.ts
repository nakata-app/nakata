import { createHash, randomUUID } from "node:crypto";
import type { ToolCall } from "../types/core.ts";
import type { WorkerEvidence } from "../swarm/evidence.ts";
import type { ToolExecutor, ToolRunner } from "./tool-execution.ts";

declare const scopeBrand: unique symbol;
declare const attestationBrand: unique symbol;
/** Host capability, not a model-visible JSON field or a serializable proof. */
export interface VerificationScope { readonly [scopeBrand]: true }
export interface ExecutionReceipt {
 readonly reference: string;
 readonly tool: string;
 readonly inputSha256: string;
 readonly outputSha256: string;
 readonly ok: boolean;
}
export interface VerificationAttestation {
 readonly [attestationBrand]: true;
 readonly kind: "observed-execution";
 readonly evidenceSha256: string;
 readonly receipts: readonly ExecutionReceipt[];
}
interface ScopeState {
 signal?: AbortSignal;
 receipts: Map<string, ExecutionReceipt>;
 pending: number;
 failed: boolean;
 closed: boolean;
}
const scopes = new WeakMap<object, ScopeState>();
const attestations = new WeakSet<object>();
const MAX_RECEIPTS = 256;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

export function createVerificationScope(signal?: AbortSignal): VerificationScope {
 const scope = Object.freeze({}) as VerificationScope;
 scopes.set(scope, { signal, receipts: new Map(), pending: 0, failed: false, closed: false });
 return scope;
}
function stateFor(scope: VerificationScope | undefined): ScopeState {
 const state = scope && typeof scope === "object" ? scopes.get(scope) : undefined;
 if (!state) throw new Error("Verifier has no host-observed execution context");
 return state;
}
export function closeVerificationScope(scope: VerificationScope): void {
 const state = stateFor(scope);
 state.closed = true;
}
function failVerificationScope(scope: VerificationScope): void {
 stateFor(scope).failed = true;
}

/** Receipts are minted ONLY after a gated tool executor really settles. They
 * prove which invocation/result was observed, not whether arbitrary prose is true.
 * In particular, reading one file does not prove an entire test suite passed. */
export function withVerificationReceipts(scope: VerificationScope, execute: ToolExecutor): ToolExecutor {
 const state = stateFor(scope);
 return async (call: ToolCall) => {
  if (state.closed || state.signal?.aborted) {
   state.failed = true;
   return { content: "Verification execution is closed or cancelled", isError: true };
  }
  if (state.receipts.size + state.pending >= MAX_RECEIPTS) {
   state.failed = true;
   return { content: "Verification receipt budget exhausted", isError: true };
  }
  state.pending++;
  try {
   // Snapshot before the tool can mutate its arguments or return object.
   const tool = call.name;
   const inputSha256 = hash(JSON.stringify(call.input));
   const result = await execute(call);
   if (state.closed || state.signal?.aborted) {
    state.failed = true;
    return { content: "Verification execution was cancelled before its result settled", isError: true };
   }
   const receipt: ExecutionReceipt = Object.freeze({
    reference: `receipt:${randomUUID()}`,
    tool,
    inputSha256,
    outputSha256: hash(result.content),
    ok: result.isError !== true,
   });
   state.receipts.set(receipt.reference, receipt);
   if (!receipt.ok) state.failed = true;
   return { ...result, content: `${result.content}\n\nSVELKA_TOOL_RECEIPT: ${JSON.stringify(receipt)}` };
  } catch (error) {
   state.failed = true;
   throw error;
  } finally {
   state.pending--;
  }
 };
}

/** Wrap outside permission/hook execution: a denied or hook-failed check cannot
 * be laundered by subsequently citing a different successful read. */
export function trackVerificationRunner(scope: VerificationScope, runner: ToolRunner): ToolRunner {
 const gate = runner.gate;
 return {
  ...runner,
  gate: async call => {
   try {
    const result = gate ? await gate(call) : { approved: true as const };
    if (!result.approved) failVerificationScope(scope);
    return result;
   } catch (error) { failVerificationScope(scope); throw error; }
  },
  exec: withVerificationReceipts(scope, runner.exec),
 };
}

/** Fail closed for fabricated, stale, failed, pending or cancelled observations.
 * Every evidence/check reference must be a receipt issued in THIS invocation.
 * This consumes the scope; even a genuine pass is not reusable in another run. */
export function attestVerificationEvidence(evidence: WorkerEvidence, scope?: VerificationScope): VerificationAttestation {
 const state = stateFor(scope);
 try {
  if (state.closed || state.signal?.aborted) throw new Error("Verifier execution context is closed or cancelled");
  if (state.pending !== 0) throw new Error("Verifier still has pending checks");
  if (state.failed) throw new Error("Verifier observed a failed or denied check");
  if (evidence.verdict !== "pass" || evidence.uncertainties.length || !evidence.claims.length || !evidence.verification.length) {
   throw new Error("Verifier has no complete positive evidence");
  }
  const references = new Set<string>();
  for (const claim of evidence.claims) {
   if (claim.uncertainty || !claim.evidence.length) throw new Error("Verifier claim is unverified");
   for (const reference of claim.evidence) references.add(reference);
  }
  for (const reference of evidence.verification) references.add(reference);
  for (const reference of references) {
   if (!state.receipts.get(reference)?.ok) throw new Error("Verifier cited evidence not observed in this execution");
  }
  if (!references.size || !state.receipts.size) throw new Error("Verifier performed no observed checks");
  const attestation = Object.freeze({ kind: "observed-execution" as const, evidenceSha256: hash(JSON.stringify(evidence)), receipts: Object.freeze([...state.receipts.values()]) }) as VerificationAttestation;
  attestations.add(attestation);
  return attestation;
 } finally { state.closed = true; }
}
export function isVerificationAttestation(value: unknown, evidence?: WorkerEvidence): value is VerificationAttestation {
 return typeof value === "object" && value !== null && attestations.has(value)
  && (evidence === undefined || (value as VerificationAttestation).evidenceSha256 === hash(JSON.stringify(evidence)));
}

export const VERIFICATION_RECEIPT_INSTRUCTIONS = `Verifier execution evidence must be host-observed, not self-reported.
After each real tool execution the host appends SVELKA_TOOL_RECEIPT with a unique reference.
For a pass, every claims[].evidence item and every verification item must be ONLY an exact receipt:... reference from this run.
Explain the result in the claim text; never fabricate references or claim that a read proves tests ran.
A failed/denied/cancelled check prevents pass. If no checks can run, report verdict fail.
Receipts attest actual execution provenance, not the semantic truth of arbitrary claims.`;
