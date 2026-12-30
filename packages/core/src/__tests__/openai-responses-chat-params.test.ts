import { afterEach, describe, expect, it, vi } from "vitest";
import Server from "../server";
import { OpenAIResponsesTransformer } from "../transformer/openai.responses.transformer";
import { getHealthStore } from "../services/provider-health";
import { resetFallbackPromotionStore } from "../utils/fallback-promotion";

/**
 * Chat-native fields (`reasoning_effort`, `max_tokens`, `max_completion_tokens`)
 * travelling into an OpenAI Responses provider (`openai-responses` transformer).
 * Responses only accepts `reasoning.effort` and `max_output_tokens`; official
 * api.openai.com/v1/responses answers a top-level `reasoning_effort` with 400
 * "Unsupported parameter: 'reasoning_effort'" and `max_completion_tokens` with
 * 400 "Unsupported parameter". All fixtures are synthetic (mock fetch, no
 * network, no live config).
 */

const responsesUrl = "https://api.openai.com/v1/responses";
const chatUpstreamUrl = "https://chat.example.com/v1/chat/completions";
const model = "gpt-6.3-astra";
const tools = [
  {
    type: "function",
    function: {
      name: "get_time",
      description: "Get time for a timezone",
      parameters: { type: "object", properties: { tz: { type: "string" } }, required: ["tz"] },
    },
  },
];
const encoder = new TextEncoder();

function sseResponse(events: Array<{ type: string; [k: string]: unknown }>): Response {
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(
    new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encoder.encode(body)); c.close(); } }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

function completedToolResponse(): Response {
  const call = { type: "function_call", call_id: "call_1", name: "get_time", arguments: '{"tz":"UTC"}' };
  return Response.json({
    id: "resp_1", object: "response", status: "completed", model,
    output: [call],
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  });
}

function streamToolResponse(): Response {
  return sseResponse([
    { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model } },
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_time", arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"tz":"UTC"}' },
    { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_time", arguments: '{"tz":"UTC"}' } },
    { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", model,
      output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "get_time", arguments: '{"tz":"UTC"}' }],
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } },
  ]);
}

describe("OpenAIResponsesTransformer — Chat field normalization", () => {
  const t = new OpenAIResponsesTransformer();
  const base = { model, messages: [{ role: "user" as const, content: "hi" }] };
  // Chat-only fields (reasoning_effort / max_output_tokens) are not declared on
  // UnifiedChatRequest; build via a typed helper so tsc sees any, not excess keys.
  const chatRequest = (extra: Record<string, unknown>): any => ({ ...base, ...extra });

  it("folds top-level reasoning_effort into reasoning.effort verbatim and drops Chat keys", async () => {
    const input: any = Object.freeze(chatRequest({ reasoning_effort: "low", max_tokens: 512, max_completion_tokens: 256 }));
    const out: any = await t.transformRequestIn(input as any);
    expect(out.reasoning).toEqual({ effort: "low" });
    expect(out).not.toHaveProperty("reasoning_effort");
    expect(out).not.toHaveProperty("max_tokens");
    expect(out).not.toHaveProperty("max_completion_tokens");
    expect(out.max_output_tokens).toBe(256); // max_completion_tokens (current Chat) beats legacy max_tokens
    // original untouched for later attempts
    expect(input).toHaveProperty("reasoning_effort", "low");
    expect(input).toHaveProperty("max_tokens", 512);
    expect(input).toHaveProperty("max_completion_tokens", 256);
    expect((input as any).reasoning).toBeUndefined();
  });

  it("forwards non-lowercase and 'none' values verbatim without inventing a summary", async () => {
    for (const effort of ["none", "Minimal", "minimal"]) {
      const out: any = await t.transformRequestIn(chatRequest({ reasoning_effort: effort }));
      expect(out.reasoning).toEqual({ effort });
    }
  });

  it("lets an explicit reasoning object keep its effort while filling a missing one", async () => {
    const both: any = await t.transformRequestIn(
      chatRequest({ reasoning_effort: "low", reasoning: { effort: "high", summary: "detailed" } })
    );
    expect(both.reasoning).toEqual({ effort: "high", summary: "detailed" });
    expect(both).not.toHaveProperty("reasoning_effort");

    const partial: any = await t.transformRequestIn(
      chatRequest({ reasoning_effort: "medium", reasoning: { enabled: true } })
    );
    expect(partial.reasoning).toEqual({ effort: "medium", summary: "auto" });

    // native reasoning only -> unchanged shape
    const nativeOnly: any = await t.transformRequestIn(chatRequest({ reasoning: { effort: "high", summary: "concise" } }));
    expect(nativeOnly.reasoning).toEqual({ effort: "high", summary: "concise" });
  });

  it("ignores blank/non-string reasoning_effort and invalid output caps", async () => {
    const blank: any = await t.transformRequestIn(chatRequest({ reasoning_effort: "   ", max_tokens: 0 }));
    expect(blank).not.toHaveProperty("reasoning");
    expect(blank).not.toHaveProperty("reasoning_effort");
    expect(blank).not.toHaveProperty("max_output_tokens");

    const negative: any = await t.transformRequestIn(chatRequest({ max_tokens: -5, max_completion_tokens: NaN }));
    expect(negative).not.toHaveProperty("max_output_tokens");
  });

  it("preserves a native max_output_tokens over Chat caps, and keeps Codex reasoning untouched", async () => {
    const out: any = await t.transformRequestIn(chatRequest({
      max_output_tokens: 128, max_tokens: 4096, max_completion_tokens: 2048,
      reasoning: { effort: "medium", summary: "auto" },
    }));
    expect(out.max_output_tokens).toBe(128);
    expect(out).not.toHaveProperty("max_tokens");
    expect(out).not.toHaveProperty("max_completion_tokens");
    expect(out.reasoning).toEqual({ effort: "medium", summary: "auto" });
  });
});

describe("OpenAI Responses request dispatch (wire)", () => {
  let server: Server;

  afterEach(async () => {
    vi.unstubAllGlobals();
    await server?.app.close();
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  async function boot(providers: any[], Router: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    server = new Server({
      logger: false, useJsonFile: false, useEnvFile: false, useEnvironmentVariables: false,
      initialConfig: { providers, Router, ...extra },
    });
    await server.ready();
    await server.registerNamespace("/");
  }

  const responsesProvider = () => ({
    name: "openAi", api_base_url: responsesUrl, api_key: "test-key", models: [model],
    transformer: { use: ["openai-responses"] },
  });

  it("Chat inbound tools + reasoning_effort + max_completion_tokens reaches /v1/responses as Responses params (non-stream)", async () => {
    const wire: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url) !== responsesUrl) throw new Error("Unexpected upstream: " + String(url));
      wire.push(JSON.parse(String(init.body)));
      return completedToolResponse();
    });
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server.app.inject({
      method: "POST", url: "/v1/chat/completions",
      payload: {
        model, max_completion_tokens: 512, reasoning_effort: "low", tools,
        messages: [{ role: "user", content: "What time is it in UTC? Use the tool." }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({ model, reasoning: { effort: "low" }, max_output_tokens: 512 });
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
    expect(wire[0]).not.toHaveProperty("max_tokens");
    expect(wire[0]).not.toHaveProperty("max_completion_tokens");
    expect(wire[0].tools?.[0]).toMatchObject({ type: "function", name: "get_time" });
    const choice = JSON.parse(res.body).choices?.[0];
    expect(choice?.message?.tool_calls?.[0]?.function?.name ?? choice?.finish_reason).toBeTruthy();
    expect(JSON.stringify(JSON.parse(res.body))).toContain("get_time");
  });

  it("Chat inbound streaming with reasoning_effort + tools streams tool calls back cleanly", async () => {
    const wire: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url) !== responsesUrl) throw new Error("Unexpected upstream");
      wire.push(JSON.parse(String(init.body)));
      return streamToolResponse();
    });
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server.app.inject({
      method: "POST", url: "/v1/chat/completions",
      payload: { model, stream: true, reasoning_effort: "low", tools, messages: [{ role: "user", content: "time?" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire[0].reasoning).toEqual({ effort: "low" });
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
    expect(res.body).toContain("tool_calls");
    expect(res.body).toContain("get_time");
    expect(res.body).toContain("UTC");
  });

  it("Messages thinking + tools + max_tokens keeps the output cap as max_output_tokens on the wire", async () => {
    const wire: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url) !== responsesUrl) throw new Error("Unexpected upstream");
      wire.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "resp_1", object: "response", status: "completed", model,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      });
    });
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server.app.inject({
      method: "POST", url: "/v1/messages",
      payload: {
        model, max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire[0]).not.toHaveProperty("max_tokens");
    expect(wire[0]).not.toHaveProperty("max_completion_tokens");
    expect(wire[0].max_output_tokens).toBe(4096);
    expect(wire[0].reasoning?.effort).toBeDefined();
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
  });

  it("a second turn carrying tool results and prior reasoning round-trips without Chat-only fields", async () => {
    const wire: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url) !== responsesUrl) throw new Error("Unexpected upstream");
      wire.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "resp_2", object: "response", status: "completed", model,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "12:00" }] }],
        usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
      });
    });
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server.app.inject({
      method: "POST", url: "/v1/chat/completions",
      payload: {
        model, reasoning_effort: "medium", tools,
        messages: [
          { role: "user", content: "What time is it in UTC?" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } }] },
          { role: "tool", tool_call_id: "call_1", content: "12:00" },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire[0].reasoning).toEqual({ effort: "medium" });
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
    const types = (wire[0].input as any[]).map((i) => i.type ?? `msg:${i.role}`);
    expect(types).toContain("function_call");
    expect(types).toContain("function_call_output");
  });

  it("native Responses /v1/responses inbound keeps its own reasoning and cap", async () => {
    const wire: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url) !== responsesUrl) throw new Error("Unexpected upstream");
      wire.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "resp_3", object: "response", status: "completed", model,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      });
    });
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server.app.inject({
      method: "POST", url: "/v1/responses",
      payload: { model, input: "say ok", reasoning: { effort: "high", summary: "detailed" }, max_output_tokens: 256 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire).toHaveLength(1);
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
    expect(wire[0].reasoning?.effort).toBe("high");
    expect(wire[0].max_output_tokens).toBe(256);
  });

  it("fallback from a Responses attempt to a Chat attempt does not inherit Responses-only fields", async () => {
    const seen: Record<string, any> = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const u = String(url);
      const body = JSON.parse(String(init.body));
      if (u === responsesUrl) { seen.responses = body; return Response.json({ error: { message: "overloaded" } }, { status: 503 }); }
      if (u === chatUpstreamUrl) { seen.chat = body; return Response.json({ id: "c1", object: "chat.completion", model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }); }
      throw new Error("Unexpected upstream " + u);
    });
    await boot(
      [
        responsesProvider(),
        { name: "chatFallback", api_base_url: chatUpstreamUrl, api_key: "test-key", models: [model], transformer: { use: ["OpenAI"] } },
      ],
      { default: `openAi,${model}`, enableFallback: true },
      { fallback: { default: [`chatFallback,${model}`] } },
    );
    const res = await server.app.inject({
      method: "POST", url: "/v1/chat/completions",
      payload: { model, reasoning_effort: "low", max_completion_tokens: 512, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(seen.responses).toBeTruthy();
    expect(seen.responses).not.toHaveProperty("reasoning_effort");
    expect(seen.responses.reasoning).toEqual({ effort: "low" });
    // The chat fallback must see the original Chat fields, not Responses leftovers.
    expect(seen.chat).toMatchObject({ reasoning_effort: "low", max_completion_tokens: 512 });
    expect(seen.chat).not.toHaveProperty("input");
    expect(seen.chat).not.toHaveProperty("max_output_tokens");
    expect(seen.chat).not.toHaveProperty("reasoning");
  });
});
