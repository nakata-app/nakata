// Svelka telemetry: lightweight tracing without external dependencies.
//
// Provides:
// - Span-based tracing (start/end with duration)
// - Metric counters (tool calls, tokens, errors)
// - Structured logging (JSON lines to stderr or file)
// - No OpenTelemetry SDK dependency (zero-cost when disabled)
//
// Enable: SVELKA_TELEMETRY=1 or SVELKA_TELEMETRY_FILE=/path/to/log.jsonl

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Span {
  name: string;
  startTime: number;
  attributes?: Record<string, unknown>;
  end(endTime?: number, status?: "ok" | "error", error?: string): void;
}
// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const enabled = process.env.SVELKA_TELEMETRY === "1";
const logFile = process.env.SVELKA_TELEMETRY_FILE;
let fileFd: number | null = null;

if (enabled && logFile) {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    fileFd = require("node:fs").openSync(logFile, "a");
  } catch {
    // silent fail
  }
}

// ---------------------------------------------------------------------------
// Span API
// ---------------------------------------------------------------------------

export function startSpan(
  name: string,
  attributes?: Record<string, unknown>,
): Span {
  if (!enabled) {
    return {
      name,
      startTime: 0,
      attributes,
      end: () => {},
    };
  }

  const span: Span = {
    name,
    startTime: performance.now(),
    attributes,
    end(endTime?: number, status: "ok" | "error" = "ok", error?: string) {
      const duration = (endTime ?? performance.now()) - span.startTime;
      logEvent("span", {
        name: span.name,
        durationMs: Math.round(duration * 100) / 100,
        status,
        error,
        ...span.attributes,
      });
    },
  };

  return span;
}

// ---------------------------------------------------------------------------
// Metric API
// ---------------------------------------------------------------------------

const counters = new Map<string, number>();

export function incrementCounter(
  name: string,
  value: number = 1,
  attributes?: Record<string, unknown>,
): void {
  if (!enabled) return;

  const key = attributes ? `${name}:${JSON.stringify(attributes)}` : name;
  counters.set(key, (counters.get(key) ?? 0) + value);
}
// ---------------------------------------------------------------------------
// Event logging
// ---------------------------------------------------------------------------

export function logEvent(
  type: string,
  data: Record<string, unknown>,
): void {
  if (!enabled) return;

  const event = {
    timestamp: new Date().toISOString(),
    type,
    ...data,
  };

  if (fileFd !== null) {
    try {
      appendFileSync(fileFd, JSON.stringify(event) + "\n");
    } catch {
      // silent fail
    }
  } else {
    process.stderr.write(JSON.stringify(event) + "\n");
  }
}
// ---------------------------------------------------------------------------
// Flush on exit
// ---------------------------------------------------------------------------

export function flush(): void {
  if (fileFd !== null) {
    try {
      require("node:fs").fsyncSync(fileFd);
    } catch {
      // silent fail
    }
  }
}

process.on("exit", flush);
// Do not register SIGINT/SIGTERM handlers here. Owning those signals preempts
// the app-level handlers (TUI cleanup / headless teardown) registered later:
// telemetry would process.exit(130) before the terminal restore sequence is
// emitted. Graceful exits still flush via "exit". See wire-listener-singleton
// for the same guideline.
