import { randomUUID } from "node:crypto";
import type { ToolCall } from "../types/core.ts";
import type { ToolResult } from "./tool-execution.ts";

export type ToolOperationStatus =
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "canceling"
  | "canceled";

export interface ToolOperation {
  id: string;
  toolCallId: string;
  toolName: string;
  status: ToolOperationStatus;
  version: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: ToolResult;
}

export interface ToolOperationUpdate {
  operation: ToolOperation;
}

export interface ToolOperationManager {
  submit(call: ToolCall, runner: () => Promise<ToolResult>): ToolOperation;
  wait(id: string): Promise<ToolResult>;
  get(id: string): ToolOperation | undefined;
  cancel(id: string, reason?: string): Promise<void>;
  /** Consume terminal operations once, in settlement order, without waiting. */
  drainSettled(): ToolOperation[];
  /** Resolve when the next operation reaches a terminal state. */
  waitForSettled(signal?: AbortSignal): Promise<ToolOperation>;
  subscribe(listener: (update: ToolOperationUpdate) => void): () => void;
}

/**
 * Agent-run operation manager.
 *
 * The manager lifetime is deliberately longer than one tool batch. A model turn
 * may stop, receive new user steering, and continue while the underlying
 * operation state remains addressable by a stable id. Persistence/recovery is a
 * separate adapter concern; this core owns lifecycle semantics only.
 */
export class LocalToolOperationManager implements ToolOperationManager {
  private readonly operations = new Map<string, ToolOperation>();
  private readonly runners = new Map<string, Promise<ToolResult>>();
  private readonly listeners = new Set<(update: ToolOperationUpdate) => void>();
  private readonly settled: string[] = [];
  private readonly drained = new Set<string>();
  private readonly settlementWaiters = new Set<(operation: ToolOperation) => void>();

  subscribe(listener: (update: ToolOperationUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(id: string): ToolOperation | undefined {
    const operation = this.operations.get(id);
    return operation ? { ...operation } : undefined;
  }

  submit(call: ToolCall, runner: () => Promise<ToolResult>): ToolOperation {
    const now = Date.now();
    const operation: ToolOperation = {
      id: randomUUID(),
      toolCallId: call.id,
      toolName: call.name,
      status: "running",
      version: 1,
      createdAt: now,
      startedAt: now,
    };
    this.operations.set(operation.id, operation);
    this.publish(operation);

    const promise = new Promise<ToolResult>((resolve) => {
      let settled = false;
      const resolveOnce = (result: ToolResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      void Promise.resolve()
        .then(runner)
        .then((result) => {
          const current = this.operations.get(operation.id);
          if (current?.status === "canceling") {
            const canceled: ToolResult = {
              content: "Tool operation canceled after execution settled.",
              isError: true,
            };
            this.update(operation.id, {
              status: "canceled",
              version: current.version + 1,
              finishedAt: Date.now(),
              result: canceled,
            });
            resolveOnce(canceled);
            return;
          }
          this.update(operation.id, {
            status: result.isError ? "failed" : "completed",
            version: (current?.version ?? 1) + 1,
            finishedAt: Date.now(),
            result,
          });
          resolveOnce(result);
        })
        .catch((error) => {
          const result: ToolResult = {
            content: error instanceof Error ? error.message : String(error),
            isError: true,
          };
          const current = this.operations.get(operation.id);
          this.update(operation.id, {
            status: current?.status === "canceling" ? "canceled" : "failed",
            version: (current?.version ?? 1) + 1,
            finishedAt: Date.now(),
            result,
          });
          resolveOnce(result);
        });
    });

    this.runners.set(operation.id, promise);
    return { ...operation };
  }

  private takeSettled(): ToolOperation | undefined {
    while (this.settled.length > 0) {
      const id = this.settled.shift()!;
      if (this.drained.has(id)) continue;
      const operation = this.operations.get(id);
      if (!operation || !isTerminal(operation.status)) continue;
      this.drained.add(id);
      return { ...operation };
    }
    return undefined;
  }

  drainSettled(): ToolOperation[] {
    const drained: ToolOperation[] = [];
    for (;;) {
      const operation = this.takeSettled();
      if (!operation) return drained;
      drained.push(operation);
    }
  }

  waitForSettled(signal?: AbortSignal): Promise<ToolOperation> {
    const ready = this.takeSettled();
    if (ready) return Promise.resolve(ready);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    return new Promise<ToolOperation>((resolve, reject) => {
      const waiter = (operation: ToolOperation) => {
        cleanup();
        this.drained.add(operation.id);
        const queued = this.settled.indexOf(operation.id);
        if (queued >= 0) this.settled.splice(queued, 1);
        resolve({ ...operation });
      };
      const onAbort = () => { cleanup(); reject(signal?.reason ?? new Error("aborted")); };
      const cleanup = () => {
        this.settlementWaiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      this.settlementWaiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async wait(id: string): Promise<ToolResult> {
    const runner = this.runners.get(id);
    if (!runner) throw new Error(`unknown tool operation: ${id}`);
    return runner;
  }

  async cancel(id: string, reason = "Tool operation canceled."): Promise<void> {
    const current = this.operations.get(id);
    if (!current || current.status === "completed" || current.status === "failed" || current.status === "canceled") {
      return;
    }
    this.update(id, {
      status: "canceling",
      version: current.version + 1,
      result: { content: reason, isError: true },
    });
  }

  private update(
    id: string,
    patch: Partial<Omit<ToolOperation, "id" | "toolCallId" | "toolName" | "createdAt">>,
  ): void {
    const current = this.operations.get(id);
    if (!current) return;
    const next = { ...current, ...patch };
    this.operations.set(id, next);
    if (isTerminal(next.status) && !isTerminal(current.status)) {
      this.settled.push(id);
      const waiter = this.settlementWaiters.values().next().value;
      if (waiter) { this.settlementWaiters.delete(waiter); waiter({ ...next }); }
    }
    this.publish(next);
  }

  private publish(operation: ToolOperation): void {
    const update = { operation: { ...operation } };
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch {
        // Observability must never break tool execution.
      }
    }
  }
}


function isTerminal(status: ToolOperationStatus): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}
