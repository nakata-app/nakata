import { afterEach, describe, expect, test } from "bun:test";
import { retrieveNakataCloudMemory, recordNakataCloudMemoryFeedback } from "./nakata-cloud-memory.ts";

const previousFlag = process.env.NAKATA_CLOUD_MEMORY;
afterEach(() => {
  if (previousFlag === undefined) delete process.env.NAKATA_CLOUD_MEMORY;
  else process.env.NAKATA_CLOUD_MEMORY = previousFlag;
});

describe("Nakata shared account memory", () => {
  test("sends a redacted authenticated turn to the Worker and returns only validated ids", async () => {
    process.env.NAKATA_CLOUD_MEMORY = "1";
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const result = await retrieveNakataCloudMemory({
      userText: "Remember this preference. Authorization: Bearer secret-token-123456789",
      conversationId: "session_12345678",
      token: "pst_test_token",
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenInit = init;
        return Response.json({
          ok: true,
          available: true,
          context: "# Shared Nakata Memory\\n- [id=12] prefers Turkish.",
          memoryIds: [12, 12, 0, -2, "13", Number.MAX_SAFE_INTEGER + 1],
        });
      },
    });
    expect(seenUrl).toBe("https://nakata.app/api/chat/memory/turn");
    expect(new Headers(seenInit?.headers).get("Authorization")).toBe("Bearer pst_test_token");
    const body = JSON.parse(String(seenInit?.body));
    expect(body.conversationId).toBe("session_12345678");
    expect(body.userText).not.toContain("secret-token");
    expect(result).toEqual({
      promptSection: "# Shared Nakata Memory\\n- [id=12] prefers Turkish.",
      ids: [12],
    });
  });

  test("reports feedback for only validated surfaced ids", async () => {
    process.env.NAKATA_CLOUD_MEMORY = "1";
    let seenBody: unknown;
    const result = await recordNakataCloudMemoryFeedback({
      ids: [8, 8, 0, -1, 9],
      success: true,
      token: "pst_test_token",
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://nakata.app/api/chat/memory/feedback");
        seenBody = JSON.parse(String(init?.body));
        return Response.json({ updated: 2, missing: 0 });
      },
    });
    expect(seenBody).toEqual({ ids: [8, 9], success: true });
    expect(result).toEqual({ updated: 2, missing: 0 });
  });

  test("is opt-in outside the desktop runtime and rejects invalid conversation IDs", async () => {
    delete process.env.NAKATA_CLOUD_MEMORY;
    const fetchImpl = async () => { throw new Error("must not fetch"); };
    expect(await retrieveNakataCloudMemory({
      userText: "Useful text that should not be sent",
      conversationId: "session_12345678",
      token: "pst_test_token",
      fetchImpl,
    })).toBeNull();
    process.env.NAKATA_CLOUD_MEMORY = "1";
    expect(await retrieveNakataCloudMemory({
      userText: "Useful text",
      conversationId: "../not-safe",
      token: "pst_test_token",
      fetchImpl,
    })).toBeNull();
  });

  test("service and auth failures are fail-open", async () => {
    process.env.NAKATA_CLOUD_MEMORY = "1";
    expect(await retrieveNakataCloudMemory({
      userText: "A harmless statement with enough words to test fail-open behavior",
      conversationId: "session_12345678",
      token: "pst_test_token",
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    })).toBeNull();
  });
});
