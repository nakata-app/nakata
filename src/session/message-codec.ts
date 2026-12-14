// Decode optional stored message fields without database access or side effects.
import type { ImageContent, ToolCall } from "../types/core.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseOptionalMetadata(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function validToolCall(value: unknown): value is ToolCall {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.name !== "string" || !value.name) return false;
  if (!isRecord(value.input)) return false;
  if (value.thoughtSignature !== undefined && typeof value.thoughtSignature !== "string") return false;
  if (value.runtimeModel !== undefined && typeof value.runtimeModel !== "string") return false;
  if (value.runtimeProvider !== undefined && typeof value.runtimeProvider !== "string") return false;
  return true;
}

export function parseOptionalToolCalls(value: string | null): ToolCall[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return undefined;
    const calls = parsed.filter(validToolCall);
    return calls.length ? calls : undefined;
  } catch {
    return undefined;
  }
}

function validImage(value: unknown): value is ImageContent {
  return isRecord(value)
    && typeof value.mediaType === "string" && value.mediaType.length > 0
    && typeof value.data === "string" && value.data.length > 0;
}

export function parseOptionalImages(value: string | null): ImageContent[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return undefined;
    const images = parsed.filter(validImage);
    return images.length ? images : undefined;
  } catch {
    return undefined;
  }
}
