#!/usr/bin/env bun
// Mock OpenAI-compatible SSE provider for leak measurement. Never spends money,
// never touches a real API. Responds to POST /v1/chat/completions with a
// streaming chat completion.
//
// Env:
//   MOCK_PORT           listen port (default 8947)
//   MOCK_MODE           stream | tool_loop | text_stop  (default stream)
//   MOCK_TOKENS         number of content chunks to emit (default 1000)
//   MOCK_DELAY_MS       delay between chunks (default 2)
//   MOCK_WORDS          repeat word block for content (default "leak-probe ")
//   MOCK_TOOL_NAME      tool name for tool_loop mode (default Read)
//   MOCK_TOOL_ARG       JSON-stringified tool args (default {"file_path":"/dev/null"})
//   MOCK_HUGE_USAGE     include usage chunk at end (default 1)
//
// Wire format (OpenAI streaming): each SSE data line is a JSON object with
//   {"choices":[{"delta":{"content": "...", "reasoning_content": "..."}}]}
// terminated by \n\n, then finish_reason, optional usage chunk, then
// `data: [DONE]`.

const PORT = Number(process.env.MOCK_PORT ?? 8947);
const MODE = process.env.MOCK_MODE ?? "stream";
const TOKENS = Number(process.env.MOCK_TOKENS ?? 1000);
const DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 2);
const WORD = process.env.MOCK_WORDS ?? "leak-probe ";
const TOOL_NAME = process.env.MOCK_TOOL_NAME ?? "Read";
const TOOL_ARG = process.env.MOCK_TOOL_ARG ?? JSON.stringify({ file_path: "/dev/null" });
// Rotate tool calls across requests so the engine's doom-loop guard (which
// aborts after N identical calls) never fires; a long agentic loop needs a
// varied tool stream.
const TOOL_ROTATE =
  process.env.MOCK_TOOL_ROTATE === "1"
    ? [
        { name: "Read", args: { file_path: "/dev/null" } },
        { name: "Glob", args: { pattern: "*.ts" } },
        { name: "Grep", args: { pattern: "TODO", path: "/dev/null" } },
        { name: "Bash", args: { command: "echo tick" } },
      ]
    : null;

let requests = 0;
let lastRequestedTokens = 0;

function chunk(content: string, reasoning?: string): string {
  const delta: Record<string, unknown> = {};
  if (reasoning) delta.reasoning_content = reasoning;
  if (content) delta.content = content;
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

function finish(reason: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`;
}

function toolChunk(): string {
  const tc = TOOL_ROTATE
    ? TOOL_ROTATE[requests % TOOL_ROTATE.length]
    : { name: TOOL_NAME, args: JSON.parse(TOOL_ARG) };
  return `data: ${JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, id: `call_mock_${requests}`, function: { name: tc.name, arguments: JSON.stringify(tc.args) } },
          ],
        },
      },
    ],
  })}\n\n`;
}

function usageChunk(): string {
  return `data: ${JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: TOKENS }, choices: [] })}\n\n`;
}

Bun.serve({
  port: PORT,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return new Response("ok");
    }
    if (req.method === "GET" && url.pathname === "/stats") {
      return Response.json({ requests, lastRequestedTokens });
    }
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({
        object: "list",
        data: [{ id: "mock-model", object: "model", owned_by: "local" }],
      });
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404 });
    }
    requests++;
    const body = await req.text();
    try {
      const parsed = JSON.parse(body);
      lastRequestedTokens = parsed.max_tokens ?? 0;
    } catch { /* ignore */ }

    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        const emit = (s: string) => controller.enqueue(enc.encode(s));
        try {
          if (MODE === "tool_loop") {
            // Always answer with one tool call; the agent loop will re-query.
            emit(toolChunk());
            emit(finish("tool_calls"));
            emit(usageChunk());
            emit("data: [DONE]\n\n");
            controller.close();
            return;
          }
          if (MODE === "text_stop") {
            emit(chunk("ok"));
            emit(finish("stop"));
            emit(usageChunk());
            emit("data: [DONE]\n\n");
            controller.close();
            return;
          }
          // stream mode: emit TOKENS chunks, optionally reasoning then content.
          const reasoning = TOKENS > 0 && process.env.MOCK_REASONING === "1";
          for (let i = 0; i < TOKENS; i++) {
            if (reasoning && i % 2 === 0) {
              emit(chunk("", `${WORD}`));
            } else {
              emit(chunk(`${WORD}`));
            }
            if (DELAY_MS > 0) await Bun.sleep(DELAY_MS);
          }
          emit(finish("stop"));
          if (process.env.MOCK_HUGE_USAGE !== "0") emit(usageChunk());
          emit("data: [DONE]\n\n");
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  },
});

console.error(`[mock-sse] listening :${PORT} mode=${MODE} tokens=${TOKENS} delay=${DELAY_MS}ms`);
