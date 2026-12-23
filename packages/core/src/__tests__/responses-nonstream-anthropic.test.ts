import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate HOME/config before the transformer module graph resolves DATA_DIR so
// nothing in this suite can touch a real usage database.
const tempHome = mkdtempSync(join(tmpdir(), "ccr-responses-nonstream-"));
for (const key of ["HOME", "USERPROFILE", "CCR_CONFIG_DIR"]) vi.stubEnv(key, tempHome);
const { OpenAIResponsesTransformer } = await import("../transformer/openai.responses.transformer");
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(tempHome, { recursive: true, force: true });
});

/**
 * A non-stream /v1/responses client routed to an Anthropic-compatible provider
 * (/v1/messages) used to receive an empty assistant message: the non-stream
 * branch assumed OpenAI Chat JSON and read choices[0].message, which an
 * Anthropic body does not have, so text, thinking and tool_use were dropped
 * while usage still mapped — a 200 with no content.
 *
 * These tests pin the shape-aware conversion, its parity with the streaming
 * converter's item shapes, and the two adjacent guarantees that keep failures
 * honest: an Anthropic error body must stay an error, and a non-JSON body must
 * come back intact instead of consumed.
 */
function ctx(overrides: Record<string, unknown> = {}) {
  return { req: { id: `req-${Math.random().toString(36).slice(2)}` }, ...overrides } as any;
}

async function convert(body: unknown, init: ResponseInit = {}, context: any = ctx()) {
  const upstream = new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const out = await new OpenAIResponsesTransformer().transformResponseIn(upstream, context);
  return { out, text: await out.text() };
}

const anthropicMessage = (content: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "msg_upstream_1",
  type: "message",
  role: "assistant",
  model: "minimax-m4",
  content,
  stop_reason: "tool_use",
  usage: { input_tokens: 12, output_tokens: 44, cache_read_input_tokens: 432, cache_creation_input_tokens: 7 },
  ...extra,
});

describe("non-stream Anthropic body → Responses API shape", () => {
  it("keeps text, thinking and tool_use instead of an empty message", async () => {
    const { out, text } = await convert(anthropicMessage([
      { type: "thinking", thinking: "need the file", signature: "sig-abc" },
      { type: "text", text: "reading a.ts" },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
    ]));
    expect(out.status).toBe(200);
    const payload = JSON.parse(text);
    expect(payload).toMatchObject({ id: "msg_upstream_1", object: "response", status: "completed", model: "minimax-m4" });
    expect(payload.output.map((item: any) => item.type)).toEqual(["reasoning", "message", "function_call"]);

    const [reasoning, message, call] = payload.output;
    expect(reasoning).toMatchObject({ id: "rs_msg_upstream_1", status: "completed" });
    expect(reasoning.summary).toEqual([{ type: "summary_text", text: "need the file" }]);
    // Parity with the streaming converter: it emits summary text only, so the
    // Anthropic thinking signature is not republished as encrypted_content.
    expect(reasoning.encrypted_content).toBeUndefined();

    expect(message).toMatchObject({ id: "msg_upstream_1_msg", role: "assistant", status: "completed" });
    expect(message.content).toEqual([{ type: "output_text", text: "reading a.ts" }]);

    expect(call).toMatchObject({
      id: "toolu_1",
      call_id: "toolu_1",
      name: "read_file",
      status: "completed",
      arguments: JSON.stringify({ path: "a.ts" }),
    });

    expect(payload.usage).toMatchObject({
      input_tokens: 12,
      output_tokens: 44,
      input_tokens_details: { cached_tokens: 432, cache_creation_tokens: 7 },
    });
  });

  it("emits one message item with real text for a text-only answer", async () => {
    const { text } = await convert(anthropicMessage([{ type: "text", text: "done" }], { stop_reason: "end_turn" }));
    const payload = JSON.parse(text);
    expect(payload.output).toHaveLength(1);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "done" }]);
  });

  it("merges repeated text blocks and keeps every tool call in order", async () => {
    const { text } = await convert(anthropicMessage([
      { type: "text", text: "first " },
      { type: "tool_use", id: "toolu_a", name: "read_file", input: { path: "a.ts" } },
      { type: "text", text: "second" },
      { type: "tool_use", id: "toolu_b", name: "bash", input: { cmd: "ls" } },
    ]));
    const payload = JSON.parse(text);
    expect(payload.output.map((item: any) => item.type)).toEqual(["message", "function_call", "function_call"]);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "first second" }]);
    expect(payload.output[1]).toMatchObject({ call_id: "toolu_a", name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) });
    expect(payload.output[2]).toMatchObject({ call_id: "toolu_b", name: "bash", arguments: JSON.stringify({ cmd: "ls" }) });
  });

  it("does not fabricate a message when the upstream reported no content blocks", async () => {
    const { text } = await convert(anthropicMessage([], { stop_reason: "end_turn" }));
    expect(JSON.parse(text).output).toEqual([]);
  });

  it("treats null or absent content as an empty answer instead of a chat wrap", async () => {
    for (const [content, status] of [[null, 200], [undefined, 429]] as const) {
      const body = anthropicMessage([] as any);
      if (content === null) body.content = null as any;
      else delete (body as any).content;
      const { out, text } = await convert(body, { status });
      const payload = JSON.parse(text);
      expect(payload.object).toBe("response");
      expect(payload.output).toEqual([]);
      expect(out.status).toBe(status);
    }
  });

  it("routes non-array, non-string content to the Anthropic path", async () => {
    for (const content of [{}, 42, true]) {
      const { text } = await convert(anthropicMessage(content as any));
      const payload = JSON.parse(text);
      expect(payload.object).toBe("response");
      expect(payload.output).toEqual([]);
    }
  });

  it("ignores junk entries inside the content array", async () => {
    const { text } = await convert(anthropicMessage([
      null,
      "loose string",
      42,
      { type: "text", text: "kept" },
    ] as any));
    const payload = JSON.parse(text);
    expect(payload.output).toHaveLength(1);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "kept" }]);
  });

  it("passes an already-serialized tool input through without double encoding", async () => {
    const { text } = await convert(anthropicMessage([
      { type: "tool_use", id: "toolu_s", name: "read_file", input: "{\"path\":\"a.ts\"}" },
    ]));
    expect(JSON.parse(text).output[0].arguments).toBe("{\"path\":\"a.ts\"}");
  });

  it("keeps a non-2xx status on an Anthropic message body", async () => {
    const { out } = await convert(anthropicMessage([{ type: "text", text: "partial" }]), { status: 400 });
    expect(out.status).toBe(400);
  });

  it("omits usage when the upstream reported none", async () => {
    const body = anthropicMessage([{ type: "text", text: "x" }]);
    delete (body as any).usage;
    const { text } = await convert(body);
    expect(JSON.parse(text)).not.toHaveProperty("usage");
  });

  it("records the inclusive Anthropic format for inclusive-cache providers", async () => {
    const context = ctx({ provider: { cacheMode: "inclusive" } });
    await convert(anthropicMessage([{ type: "text", text: "x" }]), {}, context);
    expect(context.req.sourceInputUsage).toMatchObject({ format: "anthropic-inclusive" });
  });

  it("passes a native Responses body through instead of destroying its output", async () => {
    const native = {
      id: "resp_native_1",
      object: "response",
      status: "completed",
      model: "gpt-x",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "native text" }] },
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" },
      ],
      usage: { input_tokens: 5, output_tokens: 7 },
    };
    const { out, text } = await convert(native, { headers: { "Content-Type": "application/json", "x-request-id": "req-native" } });
    expect(out.status).toBe(200);
    expect(out.headers.get("x-request-id")).toBe("req-native");
    expect(JSON.parse(text)).toEqual(native);
  });

  it("passes a failed native Responses envelope through with its status", async () => {
    const failed = { id: "resp_x", object: "response", status: "failed", model: "gpt-x", error: { message: "boom" } };
    const { out, text } = await convert(failed, { status: 500 });
    expect(out.status).toBe(500);
    expect(JSON.parse(text)).toEqual(failed);
  });

  it("passes a generic error envelope through with its status", async () => {
    const errorBody = { error: { type: "invalid_request_error", message: "bad model" } };
    const { out, text } = await convert(errorBody, { status: 400 });
    expect(out.status).toBe(400);
    expect(JSON.parse(text)).toEqual(errorBody);
  });

  it("keeps an error envelope an error even beside an empty success array", async () => {
    for (const body of [
      { error: { message: "boom" }, choices: [] },
      { error: { message: "boom" }, output: [] },
      { error: { message: "boom" }, content: [] },
    ]) {
      const { out, text } = await convert(body, { status: 400 });
      expect(out.status).toBe(400);
      expect(JSON.parse(text)).toEqual(body);
    }
  });

  it("still converts a body that carries real content next to an error field", async () => {
    // A success shape wins: the error field must not turn a usable answer into
    // a passthrough the client cannot read.
    const chat = {
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      error: { message: "stale warning" },
    };
    const { text } = await convert(chat);
    const payload = JSON.parse(text);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "hi" }]);

    // The non-chat success shapes only need to stay OUT of the error passthrough:
    // wrapChatInResponses reads `choices`, so their content is not reconstructed,
    // but the error field must not make them pass through as failures either.
    for (const body of [
      { content: [{ type: "text", text: "hi" }], error: { message: "stale warning" } },
      { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }], error: { message: "stale warning" } },
    ]) {
      const { out, text: converted } = await convert(body, { status: 400 });
      expect(out.status).toBe(200);
      expect(JSON.parse(converted).object).toBe("response");
    }
  });

  it("treats a null or non-object error field as no error", async () => {
    // No success array either: these must still fall through to the chat wrap
    // rather than being passed through as if they reported a failure.
    for (const error of [null, 42, false]) {
      const { out, text } = await convert({ error });
      expect(out.status).toBe(200);
      const payload = JSON.parse(text);
      expect(payload.object).toBe("response");
      expect(payload.output).toEqual([{ type: "message", role: "assistant", content: [] }]);
    }
  });

  it("passes a type:error body through even without an error field", async () => {
    const { out, text } = await convert({ type: "error" }, { status: 400 });
    expect(out.status).toBe(400);
    expect(JSON.parse(text)).toEqual({ type: "error" });
  });

  it("passes a native Responses envelope without an output array through", async () => {
    const incomplete = { id: "resp_q", object: "response", status: "incomplete", model: "gpt-x", output: null, incomplete_details: { reason: "max_output_tokens" } };
    const { out, text } = await convert(incomplete);
    expect(out.status).toBe(200);
    expect(JSON.parse(text)).toEqual(incomplete);
  });

  it("returns a null-body status response untouched instead of throwing", async () => {
    for (const status of [204, 205, 304]) {
      const upstream = new Response(null, { status });
      const out = await new OpenAIResponsesTransformer().transformResponseIn(upstream, ctx());
      // A null-body status rejects a body in the Response constructor, so the
      // original response must come back and nothing may throw out of the
      // transformer (the caller has no try/catch).
      expect(out).toBe(upstream);
      expect(out.status).toBe(status);
      expect(await out.text()).toBe("");
    }
  });

  it("returns a degenerate JSON body untouched instead of throwing", async () => {
    for (const body of ["null", "[]", "42", "\"text\""]) {
      const { out, text } = await convert(body, { status: 418, headers: { "Content-Type": "application/json", "x-request-id": "req-degenerate" } });
      expect(out.status).toBe(418);
      expect(out.headers.get("x-request-id")).toBe("req-degenerate");
      expect(text).toBe(body);
    }
  });

  it("accepts a string content body as a single text block", async () => {
    const { text } = await convert(anthropicMessage("plain answer" as any));
    const payload = JSON.parse(text);
    expect(payload.output).toHaveLength(1);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "plain answer" }]);
  });

  it("skips block types the streaming converter also ignores", async () => {
    const { text } = await convert(anthropicMessage([
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
      { type: "redacted_thinking", data: "opaque" },
      { type: "text", text: "visible" },
    ]));
    const payload = JSON.parse(text);
    expect(payload.output.map((item: any) => item.type)).toEqual(["message"]);
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "visible" }]);
  });

  it("still records the Anthropic usage format for input accounting", async () => {
    const context = ctx();
    await convert(anthropicMessage([{ type: "text", text: "x" }]), {}, context);
    expect(context.req.sourceInputUsage).toMatchObject({ format: "anthropic" });
  });

  it("keeps an upstream Anthropic error an error instead of a fake success", async () => {
    const errorBody = { type: "error", error: { type: "rate_limit_error", message: "slow down" } };
    const { out, text } = await convert(errorBody, { status: 429 });
    expect(out.status).toBe(429);
    expect(JSON.parse(text)).toEqual(errorBody);
  });

  it("returns a non-JSON body intact rather than consumed", async () => {
    const { out, text } = await convert("data: {\"type\":\"message_start\"}\n\n", {
      status: 502,
      headers: { "Content-Type": "text/plain" },
    });
    expect(out.status).toBe(502);
    expect(out.headers.get("Content-Type")).toBe("text/plain");
    expect(text).toBe("data: {\"type\":\"message_start\"}\n\n");
  });

  it("leaves the Chat-shaped wrap untouched", async () => {
    const { text } = await convert({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "glm-5.3-flash",
      choices: [{
        message: { role: "assistant", content: "chat text", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const payload = JSON.parse(text);
    expect(payload).toMatchObject({ id: "chatcmpl-1", object: "response", model: "glm-5.3-flash" });
    expect(payload.output[0].content).toEqual([{ type: "output_text", text: "chat text" }]);
    expect(payload.output[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" });
  });
});
