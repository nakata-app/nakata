/**
 * Account-wide memory shared by Nakata Web, Desktop, Mobile and community bots.
 *
 * The richer local Mnemonics store remains the desktop project's source of
 * workspace-specific episodes and graph facts. This adapter adds only the
 * authenticated Nakata account memory, through the Worker; the service token
 * and opaque principal never leave Cloudflare.
 */
import { getValidAccessToken } from "../auth/store.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { redactSecrets } from "../agent/secret-guard.ts";

const API_ROOT = "https://nakata.app/api/chat/memory";
const DEFAULT_TIMEOUT_MS = 1_800;
const MAX_CONTEXT_CHARS = 2_000;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;

export interface NakataCloudMemoryResult {
  promptSection: string;
  ids: number[];
}

export type CloudMemoryFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NakataCloudMemoryOptions {
  userText: string;
  conversationId: string;
  signal?: AbortSignal;
  token?: string | null;
  fetchImpl?: CloudMemoryFetch;
  home?: string;
  timeoutMs?: number;
}

function memoryIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(
    (id): id is number => Number.isSafeInteger(id) && typeof id === "number" && id > 0,
  ))].slice(0, 5);
}

/** Retrieve prior account notes and submit only a redacted current user turn. */
export async function retrieveNakataCloudMemory(
  options: NakataCloudMemoryOptions,
): Promise<NakataCloudMemoryResult | null> {
  if (process.env.NAKATA_CLOUD_MEMORY !== "1") return null;
  const conversationId = options.conversationId.trim();
  const userText = redactSecrets(options.userText).text.trim().slice(0, 4_500);
  if (!CONVERSATION_ID_RE.test(conversationId) || !userText) return null;

  let token = options.token;
  try {
    token ??= await getValidAccessToken({ home: options.home ?? runtimeHome() });
  } catch {
    return null;
  }
  if (!token) return null;

  const controller = new AbortController();
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? Math.min(options.timeoutMs!, 5_000)
    : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error("Nakata shared memory timeout")), timeoutMs);
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await (options.fetchImpl ?? fetch)(API_ROOT + "/turn", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ conversationId, userText }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json() as Record<string, unknown>;
    if (body.ok !== true || typeof body.context !== "string") return null;
    const promptSection = body.context
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
      .slice(0, MAX_CONTEXT_CHARS)
      .trim();
    return {
      promptSection,
      ids: memoryIds(body.memoryIds),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Report the final terminal outcome for notes that were actually surfaced. */
export async function recordNakataCloudMemoryFeedback(options: {
  ids: number[];
  success: boolean;
  signal?: AbortSignal;
  token?: string | null;
  fetchImpl?: CloudMemoryFetch;
  home?: string;
  timeoutMs?: number;
}): Promise<{ updated: number; missing: number } | null> {
  if (process.env.NAKATA_CLOUD_MEMORY !== "1") return null;
  const ids = memoryIds(options.ids);
  if (!ids.length) return null;
  let token = options.token;
  try {
    token ??= await getValidAccessToken({ home: options.home ?? runtimeHome() });
  } catch {
    return null;
  }
  if (!token) return null;

  const controller = new AbortController();
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? Math.min(options.timeoutMs!, 3_000)
    : 1_000;
  const timer = setTimeout(() => controller.abort(new Error("Nakata memory feedback timeout")), timeoutMs);
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await (options.fetchImpl ?? fetch)(API_ROOT + "/feedback", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ids, success: options.success }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json() as Record<string, unknown>;
    return {
      updated: typeof body.updated === "number" && Number.isSafeInteger(body.updated) ? body.updated : 0,
      missing: typeof body.missing === "number" && Number.isSafeInteger(body.missing) ? body.missing : 0,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
