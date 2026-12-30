import { describe, it, expect, vi, afterEach } from "vitest";
import Server from "../server";
import { getHealthStore } from "../services/provider-health";
import { resetFallbackPromotionStore } from "../utils/fallback-promotion";
import {
  OpenAIResponsesTransformer,
  isOfficialOpenAIResponsesTarget,
} from "../transformer/openai.responses.transformer";

const model = "gpt-6.3-astra";
const OFFICIAL_RESPONSES_URL = "https://api.openai.com/v1/responses";

const transformer = new OpenAIResponsesTransformer();

const tools = [
  {
    type: "function",
    function: {
      name: "get_time",
      description: "Get current time",
      parameters: { type: "object", properties: { tz: { type: "string" } } },
    },
  },
];

/**
 * Strict stand-in for official OpenAI Responses parameter validation.
 * Any Chat-only leftover, non-Responses reasoning field or missing input is
 * rejected with 400 so a passing test cannot hide an invalid wire body.
 */
function officialParamProblems(body: any): string[] {
  const problems: string[] = [];
  for (const key of ["reasoning_effort", "max_tokens", "max_completion_tokens", "messages", "system"]) {
    if (body[key] !== undefined) {
      problems.push(`Unsupported parameter: '${key}'`);
    }
  }
  if (body.reasoning !== undefined) {
    if (body.reasoning === null || typeof body.reasoning !== "object") {
      problems.push("reasoning must be an object");
    } else {
      if ("enabled" in body.reasoning) problems.push("Unsupported parameter: 'reasoning.enabled'");
      if (body.reasoning.effort !== undefined && typeof body.reasoning.effort !== "string") {
        problems.push("reasoning.effort must be a string");
      }
    }
  }
  const input = body.input;
  const inputEmpty =
    input === undefined ||
    (Array.isArray(input) && input.length === 0) ||
    (typeof input === "string" && input.trim() === "");
  if (inputEmpty) problems.push("Missing required parameter: 'input'");
  if (body.max_output_tokens !== undefined && !(typeof body.max_output_tokens === "number" && body.max_output_tokens > 0)) {
    problems.push("max_output_tokens must be a positive number");
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool && tool.type === "function" && (typeof tool.name !== "string" || tool.function !== undefined)) {
        problems.push("Responses function tool requires top-level name and no nested function");
      }
    }
  }
  return problems;
}

function responsesProvider(baseUrl: string = OFFICIAL_RESPONSES_URL, extra: Record<string, unknown> = {}) {
  return {
    name: "openAi",
    api_base_url: baseUrl,
    api_key: "test-key",
    models: [model],
    transformer: { use: ["openai-responses"] },
    ...extra,
  };
}

const anthropicTools = [
  {
    name: "get_time",
    description: "Get current time",
    input_schema: { type: "object", properties: { tz: { type: "string" } } },
  },
];

describe("isOfficialOpenAIResponsesTarget (scope gate)", () => {
  it("accepts only https://api.openai.com/v1/responses (exact host, path, https, no credentials)", () => {
    expect(isOfficialOpenAIResponsesTarget("https://api.openai.com/v1/responses")).toBe(true);
    expect(isOfficialOpenAIResponsesTarget("https://api.openai.com/v1/responses/")).toBe(true);
    expect(isOfficialOpenAIResponsesTarget(" https://api.openai.com/v1/responses ")).toBe(true);
  });

  it("rejects lookalike hosts, plain http, credentials, wrong paths and non-strings", () => {
    const bad = [
      "https://api.openai.com.evil.test/v1/responses",
      "https://evil.api.openai.com/v1/responses",
      "https://openai.com/v1/responses",
      "https://api.openai.com.attacker.test/v1/responses",
      "http://api.openai.com/v1/responses",
      "https://user:pass@api.openai.com/v1/responses",
      "https://api.openai.com/v1/responses/extra",
      "https://api.openai.com/v1/chat/completions",
      "https://chatgpt.com/backend-api/codex/responses",
      "https://api.openai.com:8443/v1/responses",
      "",
      undefined,
      null,
      42,
      "not a url",
    ];
    for (const value of bad) {
      expect(isOfficialOpenAIResponsesTarget(value), String(value)).toBe(false);
    }
  });
});

describe("OpenAIResponsesTransformer Chat field mapping (unit)", () => {
  it("maps reasoning_effort into reasoning.effort and deletes the Chat field (official target)", async () => {
    const input: any = {
      model,
      max_tokens: 512,
      reasoning_effort: "low",
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
    };
    const snapshot = JSON.parse(JSON.stringify(input));
    const out: any = await transformer.transformRequestIn(structuredClone(input), { baseUrl: OFFICIAL_RESPONSES_URL } as any);
    expect(out.reasoning).toEqual({ effort: "low" });
    expect(out).not.toHaveProperty("reasoning_effort");
    expect(out.max_output_tokens).toBe(512);
    expect(out).not.toHaveProperty("max_tokens");
    expect(out).not.toHaveProperty("max_completion_tokens");
    expect(input).toEqual(snapshot);
  });

  it("leaves NON-official targets byte-identical to pre-existing behaviour", async () => {
    const input: any = {
      model,
      max_tokens: 512,
      max_completion_tokens: 256,
      max_output_tokens: 128,
      reasoning_effort: "low",
      messages: [{ role: "user", content: "hi" }],
    };
    for (const baseUrl of [
      "https://relay.example.com/v1/responses",
      "https://api.openai.com.evil.test/v1/responses",
      "http://api.openai.com/v1/responses",
      "https://chatgpt.com/backend-api/codex/responses",
      undefined,
    ]) {
      const out: any = await transformer.transformRequestIn(
        structuredClone(input),
        { baseUrl } as any
      );
      // Pre-existing openai-responses only deleted max_tokens and rebuilt reasoning.
      expect(out.max_output_tokens, String(baseUrl)).toBe(128);
      expect(out.max_completion_tokens, String(baseUrl)).toBe(256);
      expect(out).not.toHaveProperty("max_tokens");
      expect(out.reasoning_effort, String(baseUrl)).toBe("low");
      expect(out.reasoning, String(baseUrl)).toBeUndefined();
    }
  });

  it("keeps a caller reasoning object summary and never overrides explicit effort (official)", async () => {
    const out: any = await transformer.transformRequestIn(
      structuredClone({
        model,
        reasoning: { effort: "high", summary: "concise" },
        reasoning_effort: "low",
        messages: [{ role: "user", content: "hi" }],
      } as any),
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning).toEqual({ effort: "high", summary: "concise" });
    expect(out).not.toHaveProperty("reasoning_effort");
  });

  it("falls back to chatEffort when reasoning.effort is missing, blank or non-string (L3)", async () => {
    for (const effort of [undefined, "", "   ", 42, null]) {
      const out: any = await transformer.transformRequestIn(
        {
          model,
          reasoning: { effort } as any,
          reasoning_effort: " low ",
          messages: [{ role: "user", content: "hi" }],
        } as any,
        { baseUrl: OFFICIAL_RESPONSES_URL } as any
      );
      expect(out.reasoning.effort, JSON.stringify(effort)).toBe("low");
      expect(out.reasoning).not.toHaveProperty("enabled");
    }
  });

  it("keeps chat effort verbatim after trimming and accepts the 'none' level (L3)", async () => {
    for (const [raw, expected] of [
      [" low ", "low"],
      ["none", "none"],
      ["medium", "medium"],
      ["xhigh", "xhigh"],
    ]) {
      const out: any = await transformer.transformRequestIn(
        { model, reasoning_effort: raw, messages: [{ role: "user", content: "hi" }] } as any,
        { baseUrl: OFFICIAL_RESPONSES_URL } as any
      );
      expect(out.reasoning).toEqual({ effort: expected });
    }
  });

  it("treats blank/non-string reasoning_effort as missing: removed without inventing reasoning (L3)", async () => {
    for (const raw of ["", "   ", "\t\n", 0, 123, {}, [], null]) {
      const out: any = await transformer.transformRequestIn(
        { model, reasoning_effort: raw, messages: [{ role: "user", content: "hi" }] } as any,
        { baseUrl: OFFICIAL_RESPONSES_URL } as any
      );
      expect(out).not.toHaveProperty("reasoning_effort");
      expect(out).not.toHaveProperty("reasoning");
    }
  });

  it("explicit reasoning { enabled: true } without effort or chatEffort emits only summary 'auto' (same as pre-PR)", async () => {
    const out: any = await transformer.transformRequestIn(
      {
        model,
        reasoning: { enabled: true } as any,
        messages: [{ role: "user", content: "hi" }],
      } as any,
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning).not.toHaveProperty("enabled");
    expect(out.reasoning.effort).toBeUndefined();
    // JSON.stringify drops undefined `effort` — matches pre-PR wire bytes.
    expect(JSON.parse(JSON.stringify(out.reasoning))).toEqual({ summary: "auto" });
  });

  it("explicit reasoning.enabled=false maps to effort 'none' and is never re-enabled by chat effort (M1)", async () => {
    const out: any = await transformer.transformRequestIn(
      {
        model,
        reasoning: { enabled: false, summary: "auto" } as any,
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      } as any,
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning.effort).toBe("none");
    expect(out.reasoning).not.toHaveProperty("enabled");
    expect(out).not.toHaveProperty("reasoning_effort");
  });

  it("explicit reasoning.enabled=false wins even when reasoning.effort is also present", async () => {
    const out: any = await transformer.transformRequestIn(
      {
        model,
        reasoning: { enabled: false, effort: "high" } as any,
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "hi" }],
      } as any,
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning).toEqual({ effort: "none", summary: "auto" });
  });

  it("explicit disabled reasoning with no effort maps to 'none' when a reasoning object exists", async () => {
    const out: any = await transformer.transformRequestIn(
      {
        model,
        reasoning: { enabled: false } as any,
        messages: [{ role: "user", content: "hi" }],
      } as any,
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning).toEqual({ effort: "none", summary: "auto" });
  });

  it("cap precedence: valid native max_output_tokens > max_completion_tokens > max_tokens (L4)", async () => {
    const base = { model, messages: [{ role: "user", content: "hi" }] };
    const run = async (extra: Record<string, unknown>) =>
      (await transformer.transformRequestIn(
        { ...base, ...extra } as any,
        { baseUrl: OFFICIAL_RESPONSES_URL } as any
      )) as any;

    let out = await run({ max_output_tokens: 900, max_completion_tokens: 700, max_tokens: 500 });
    expect(out.max_output_tokens).toBe(900);
    expect(out).not.toHaveProperty("max_tokens");
    expect(out).not.toHaveProperty("max_completion_tokens");

    out = await run({ max_completion_tokens: 700, max_tokens: 500 });
    expect(out.max_output_tokens).toBe(700);

    out = await run({ max_tokens: 500 });
    expect(out.max_output_tokens).toBe(500);
  });

  it("invalid native max_output_tokens never shadows a valid Chat cap, and no valid cap leaves no field (L4)", async () => {
    const base = { model, messages: [{ role: "user", content: "hi" }] };
    const run = async (extra: Record<string, unknown>) =>
      (await transformer.transformRequestIn(
        { ...base, ...extra } as any,
        { baseUrl: OFFICIAL_RESPONSES_URL } as any
      )) as any;

    for (const bad of [Number.NaN, 0, -10, "256", Number.POSITIVE_INFINITY, null]) {
      const out = await run({ max_output_tokens: bad, max_completion_tokens: 640, max_tokens: 320 });
      expect(out.max_output_tokens, String(bad)).toBe(640);
      expect(out).not.toHaveProperty("max_completion_tokens");
      expect(out).not.toHaveProperty("max_tokens");
    }

    const out = await run({ max_output_tokens: Number.NaN, max_completion_tokens: 0, max_tokens: -1 });
    expect(out).not.toHaveProperty("max_output_tokens");
    expect(out).not.toHaveProperty("max_tokens");
    expect(out).not.toHaveProperty("max_completion_tokens");
  });

  it("does not mutate the caller request (fallback safety)", async () => {
    const req: any = {
      model,
      max_tokens: 512,
      max_completion_tokens: 256,
      reasoning_effort: "low",
      messages: [{ role: "user", content: "hi" }],
    };
    const before = structuredClone(req);
    await transformer.transformRequestIn(req, { baseUrl: OFFICIAL_RESPONSES_URL } as any);
    expect(req).toEqual(before);
    expect(req).toHaveProperty("max_tokens", 512);
    expect(req).toHaveProperty("reasoning_effort", "low");
  });
});

describe("Chat / Messages -> official OpenAI Responses wire", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await server.app.close();
      server = undefined;
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  async function boot(providers: any[], Router: any, extra: Record<string, unknown> = {}) {
    server = new Server({
      logger: false, useJsonFile: false, useEnvFile: false, useEnvironmentVariables: false,
      initialConfig: { providers, Router, ...extra },
    });
    await server.ready();
    await server.registerNamespace("/");
    return server;
  }

  /** Stubbed global fetch bound to a URL allowlist — zero real network egress. */
  function stubFetch(handler: (url: string, body: any) => Response) {
    const seen: Array<{ url: string; body: any }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ url: u, body });
      return handler(u, body);
    });
    return seen;
  }

  function officialResponsesHandler(wire: any[], behavior: "tool" | "text" = "tool") {
    return (url: string, body: any): Response => {
      if (url !== OFFICIAL_RESPONSES_URL) {
        throw new Error(`Refusing unexpected upstream URL (no real egress allowed): ${url}`);
      }
      wire.push(body);
      const problems = officialParamProblems(body);
      if (problems.length > 0) {
        return Response.json(
          { error: { message: problems.join("; "), type: "invalid_request_error", param: "input" } },
          { status: 400 }
        );
      }
      const hasToolResult = Array.isArray(body.input) && body.input.some((i: any) => i?.type === "function_call_output");
      const emitTool = behavior === "tool" && !hasToolResult && Array.isArray(body.tools);
      const output = emitTool
        ? [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "get_time", arguments: '{"tz":"UTC"}' }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: hasToolResult ? "It is 12:00 UTC." : "OK" }] }];
      if (body.stream) {
        const events: any[] = [
          { type: "response.created", response: { id: "r1", object: "response", created_at: 0, model, status: "in_progress" } },
        ];
        output.forEach((item: any, i: number) => {
          const addedItem = emitTool ? { ...item, arguments: "" } : { ...item, content: [] };
          events.push({ type: "response.output_item.added", output_index: i, item: addedItem });
          if (emitTool) {
            events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: i, delta: item.arguments });
          } else {
            const text = item.content[0].text;
            events.push({ type: "response.output_text.delta", item_id: item.id || "msg_1", output_index: i, content_index: 0, delta: text });
          }
          events.push({ type: "response.output_item.done", output_index: i, item });
        });
        events.push({ type: "response.completed", response: { id: "r1", object: "response", created_at: 0, model, status: "completed", output } });
        const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({
        id: "r1",
        object: "response",
        created_at: 0,
        model,
        status: "completed",
        output,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    };
  }

  it("negative control: the strict official mock rejects legacy Chat shapes with 400", async () => {
    const wire: any[] = [];
    const seen = stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    // Call the upstream directly (bypassing CCR) with a legacy shape — not via server.
    const legacy = { model, input: "hi", reasoning_effort: "low", max_tokens: 64 };
    const r = await fetch(OFFICIAL_RESPONSES_URL, { method: "POST", body: JSON.stringify(legacy) } as any);
    expect(r.status).toBe(400);
    expect(officialParamProblems(legacy).length).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
  });

  it("Chat non-stream with reasoning_effort, max_completion_tokens and tools passes strict official validation", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model,
        reasoning_effort: "low",
        max_completion_tokens: 128,
        tools,
        messages: [{ role: "user", content: "What time is it?" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire).toHaveLength(1);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].reasoning).toEqual({ effort: "low" });
    expect(wire[0].max_output_tokens).toBe(128);
    expect(res.json().choices[0].message.tool_calls?.[0]?.function?.name).toBe("get_time");
  });

  it("Chat stream with reasoning_effort and tools emits tool call chunks and finishes cleanly", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model,
        stream: true,
        reasoning_effort: "medium",
        max_tokens: 256,
        tools,
        messages: [{ role: "user", content: "What time is it?" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].reasoning).toEqual({ effort: "medium" });
    expect(wire[0].max_output_tokens).toBe(256);
    expect(res.body).toContain("tool_calls");
    expect(res.body).toContain("get_time");
    expect(res.body).toContain("[DONE]");
  });

  it("Messages non-stream with thinking enabled and tools maps budget cap and effort", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/messages",
      payload: {
        model,
        max_tokens: 4096,
        thinking: { type: "enabled", budget_tokens: 2048 },
        tools: anthropicTools,
        messages: [{ role: "user", content: "What time is it?" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].max_output_tokens).toBe(4096);
    expect(wire[0]).not.toHaveProperty("max_tokens");
    expect(typeof wire[0].reasoning?.effort).toBe("string");
    expect(wire[0].reasoning.effort.length).toBeGreaterThan(0);
    expect(wire[0]).not.toHaveProperty("reasoning_effort");
    expect(JSON.stringify(res.json())).toContain("tool_use");
  });

  it("Messages stream with thinking enabled and tools produces a valid Responses request and tool_use SSE", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/messages",
      payload: {
        model,
        stream: true,
        max_tokens: 1024,
        thinking: { type: "enabled", budget_tokens: 512 },
        tools: anthropicTools,
        messages: [{ role: "user", content: "What time is it?" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].max_output_tokens).toBe(1024);
    expect(res.body).toContain("tool_use");
    expect(res.body).toContain("message_stop");
  });

  it("Messages with thinking disabled never gets re-enabled by an explicit reasoning_effort", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/messages",
      payload: {
        model,
        max_tokens: 1024,
        thinking: { type: "disabled" },
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].reasoning?.effort).toBe("none");
  });

  it("second turn with tool results preserves call_id, tool output and yields final text", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model,
        reasoning_effort: "low",
        max_completion_tokens: 300,
        tools,
        messages: [
          { role: "user", content: "What time is it in UTC?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "12:00" },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0].reasoning).toEqual({ effort: "low" });
    expect(wire[0].max_output_tokens).toBe(300);
    const calls = (wire[0].input as any[]).filter((i) => i.type === "function_call");
    const outputs = (wire[0].input as any[]).filter((i) => i.type === "function_call_output");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ call_id: "call_1", name: "get_time" });
    expect(outputs).toHaveLength(1);
    expect(outputs[0].call_id).toBe("call_1");
    expect(String(outputs[0].output)).toContain("12:00");
    expect(res.json().choices[0].message.content).toContain("12:00");
  });

  it("plain Chat without effort or cap produces a valid request without invented reasoning", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: { model, messages: [{ role: "user", content: "say ok" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(wire[0]).not.toHaveProperty("reasoning");
    expect(wire[0]).not.toHaveProperty("max_output_tokens");
    expect(res.json().choices[0].message.content).toBe("OK");
  });

  it("fallback from a Responses attempt to a Chat attempt does not inherit Responses-only fields", async () => {
    const responsesUrl = OFFICIAL_RESPONSES_URL;
    const chatUpstreamUrl = "https://chat-fallback.example.com/v1/chat/completions";
    const seen: Record<string, any> = {};
    const seenUrls: string[] = [];
    stubFetch((url, body) => {
      seenUrls.push(url);
      if (url === responsesUrl) {
        seen.responses = body;
        return Response.json({ error: { message: "overloaded" } }, { status: 503 });
      }
      if (url === chatUpstreamUrl) {
        seen.chat = body;
        return Response.json({
          id: "c1", object: "chat.completion", model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
      }
      throw new Error(`Refusing unexpected upstream URL: ${url}`);
    });
    await boot(
      [
        responsesProvider(),
        { name: "chatFallback", api_base_url: chatUpstreamUrl, api_key: "test-key", models: [model], transformer: { use: ["OpenAI"] } },
      ],
      { default: `openAi,${model}`, enableFallback: true },
      { fallback: { default: [`chatFallback,${model}`] } },
    );
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model,
        reasoning_effort: "low",
        max_completion_tokens: 512,
        max_tokens: 300,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(seenUrls.length).toBeGreaterThanOrEqual(2);
    expect(seenUrls.at(-1)).toBe(chatUpstreamUrl);
    expect(seenUrls.slice(0, -1).every((u) => u === responsesUrl)).toBe(true);
    expect(seen.responses).toBeTruthy();
    expect(officialParamProblems(seen.responses)).toEqual([]);
    expect(seen.responses.reasoning).toEqual({ effort: "low" });
    expect(seen.responses.max_output_tokens).toBe(512);
    // The chat fallback must see the original Chat fields, not Responses leftovers.
    expect(seen.chat).toMatchObject({ reasoning_effort: "low", max_completion_tokens: 512 });
    expect(seen.chat).not.toHaveProperty("input");
    expect(seen.chat).not.toHaveProperty("max_output_tokens");
    expect(seen.chat).not.toHaveProperty("reasoning");
  });

  it("non-official Responses upstream is untouched on the wire (old passthrough behaviour preserved)", async () => {
    const wire: any[] = [];
    const relayUrl = "https://relay.example.com/v1/responses";
    stubFetch((url, body) => {
      if (url !== relayUrl) throw new Error(`Refusing unexpected upstream URL: ${url}`);
      wire.push(body);
      return Response.json({
        id: "r1", object: "response", created_at: 0, model, status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      });
    });
    await boot([responsesProvider(relayUrl)], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model,
        reasoning_effort: "low",
        max_completion_tokens: 256,
        max_tokens: 128,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire).toHaveLength(1);
    expect(wire[0].reasoning_effort).toBe("low");
    expect(wire[0].max_completion_tokens).toBe(256);
    expect(wire[0]).not.toHaveProperty("max_output_tokens");
    expect(wire[0]).not.toHaveProperty("max_tokens");
  });

  // ── Native /v1/responses ingress (pre-existing routing/normalization scope) ──
  //
  // On main, routes.ts runs normalizeResponsesBody BEFORE transformers for every
  // /v1/responses body with `input` and without `messages`. That pre-existing step
  // rewrites body.reasoning to { enabled, effort } (dropping native `summary`) and
  // converts string `input` items into empty `messages` while deleting `input` and
  // moving `instructions` to `system`. None of that is introduced by this PR and
  // changing it would touch Codex family routing, so this PR scopes itself out of
  // it. The tests below document exact behaviour without claiming a fix.

  it("transformer itself preserves native reasoning.summary, effort and max_output_tokens when not pre-normalized (unit)", async () => {
    const out: any = await transformer.transformRequestIn(
      {
        model,
        reasoning: { effort: "high", summary: "detailed" } as any,
        max_output_tokens: 256,
        messages: [{ role: "user", content: "hi" }],
      } as any,
      { baseUrl: OFFICIAL_RESPONSES_URL } as any
    );
    expect(out.reasoning).toEqual({ effort: "high", summary: "detailed" });
    expect(out.reasoning).not.toHaveProperty("enabled");
    expect(out.max_output_tokens).toBe(256);
    expect(out).not.toHaveProperty("reasoning_effort");
  });

  it("native /v1/responses on a NON-bypass chain: text and effort reach official Responses; pre-existing normalize drops summary", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot(
      [
        responsesProvider(OFFICIAL_RESPONSES_URL, {
          transformer: { use: ["openai-responses", "cleancache"] },
        }),
      ],
      { default: `openAi,${model}` }
    );
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: {
        model,
        input: [{ role: "user", content: [{ type: "input_text", text: "say ok" }] }],
        reasoning: { effort: "high", summary: "detailed" },
        max_output_tokens: 256,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(officialParamProblems(wire[0])).toEqual([]);
    expect(Array.isArray(wire[0].input)).toBe(true);
    expect(wire[0].input.length).toBeGreaterThan(0);
    expect(JSON.stringify(wire[0].input)).toContain("say ok");
    expect(wire[0].reasoning.effort).toBe("high");
    expect(wire[0].reasoning).not.toHaveProperty("enabled");
    // Pre-existing normalizeResponsesBody strips native summary; transformer defaults to auto.
    expect(wire[0].reasoning.summary).toBe("auto");
    expect(wire[0].max_output_tokens).toBe(256);
  });

  it("documents pre-existing main defect (NOT fixed here): single-transformer /v1/responses bypass forwards normalized messages instead of input", async () => {
    const wire: any[] = [];
    stubFetch(officialResponsesHandler(wire));
    await boot([responsesProvider()], { default: `openAi,${model}` });
    const res = await server!.app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: {
        model,
        input: "say ok",
        reasoning: { effort: "high", summary: "detailed" },
        max_output_tokens: 256,
      },
    });
    // Pre-existing on origin/main (3148d77): normalizeResponsesBody turns string
    // input into messages=[] and deletes input; shouldBypassTransformers then
    // skips transformRequestIn, so upstream receives a body official Responses
    // rejects. Asserted strictly here so nobody mistakes it for a working
    // passthrough; fixing it belongs to a separate routes.ts ingress change.
    expect(res.statusCode).toBe(400);
    expect(wire.length).toBeGreaterThan(0);
    const last = wire.at(-1);
    expect(last).toHaveProperty("messages");
    expect(last.input).toBeUndefined();
    expect(officialParamProblems(last).length).toBeGreaterThan(0);
  });
});
