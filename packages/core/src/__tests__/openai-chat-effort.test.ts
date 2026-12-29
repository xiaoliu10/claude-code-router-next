import { afterEach, describe, expect, it, vi } from "vitest";
import Server from "../server";
import { AmdTransformer } from "../transformer/amd.transformer";
import { MaxTokenTransformer } from "../transformer/maxtoken.transformer";
import { DefaultThinkingTransformer } from "../transformer/defaultthinking.transformer";
import type { LLMProvider } from "../types/llm";
import { OpenAITransformer } from "../transformer/openai.transformer";
import { getHealthStore } from "../services/provider-health";
import { resetFallbackPromotionStore } from "../utils/fallback-promotion";

const chat = new OpenAITransformer();
const base = { model: "chat-model", messages: [{ role: "user" as const, content: "hello" }] };

describe("OpenAI Chat reasoning", () => {
  it.each([
    [{ effort: "low" }, "low"],
    [{ effort: "high", max_tokens: 1024 }, "high"],
    [{ max_tokens: 8192 }, "medium"],
    [{ max_tokens: 32768 }, "xhigh"],
    [{ enabled: false, effort: "high" }, "none"],
    [{ enabled: true }, "medium"],
    [{ effort: "none" }, "none"],
  ] as const)("maps %j without changing the next attempt", async (reasoning, expected) => {
    const request = Object.freeze({ ...base, reasoning });
    expect(await chat.transformRequestIn(request)).toEqual({ ...base, reasoning_effort: expected });
  });

  it("preserves explicit Chat effort and removes the unified object", async () => {
    const request = { ...base, reasoning_effort: "minimal", reasoning: { enabled: true, effort: "high" as const } };
    expect(await chat.transformRequestIn(request)).toEqual({ ...base, reasoning_effort: "minimal" });
  });

  it.each(["messages", "responses"])("leaves /%s upstream reasoning intact", async endpoint => {
    const request = { ...base, reasoning: { enabled: true } };
    const provider = { name: "other", apiKey: "test-key", models: [base.model], baseUrl: `https://example.com/v1/${endpoint}/` };
    expect(await chat.transformRequestIn(request, provider)).toBe(request);
  });

  it.each([false, true])("leaves effort for a downstream AMD adapter (model override=%s)", async override => {
    const amd = new AmdTransformer();
    const request = { ...base, model: "deepseek-test", reasoning: { effort: "max" as const } };
    const provider = {
      name: "amd", apiKey: "test-key", models: [request.model], baseUrl: "https://example.com/v1/chat/completions",
      transformer: override ? { use: [chat], [request.model]: { use: [amd] } } : { use: [chat, amd] },
    } as LLMProvider;
    const unified = await chat.transformRequestIn(request, provider);
    expect(unified).toBe(request);
    expect(await amd.transformRequestIn(unified)).toMatchObject({ reasoning_effort: "max" });
  });

  it("normalizes before a plain body transformer such as maxtoken", async () => {
    const maxtoken = new MaxTokenTransformer({ max_tokens: 128 });
    const request = { ...base, max_tokens: 4096, reasoning: { effort: "high" as const } };
    const provider = {
      name: "chat", apiKey: "test-key", models: [base.model], baseUrl: "https://example.com/v1/chat/completions",
      transformer: { use: [chat, maxtoken] },
    } as LLMProvider;
    const normalized: any = await chat.transformRequestIn(request, provider);
    expect(normalized.reasoning_effort).toBe("high");
    expect(normalized).not.toHaveProperty("reasoning");
    const final: any = await maxtoken.transformRequestIn(normalized);
    expect(final.max_tokens).toBe(128);
    expect(final.reasoning_effort).toBe("high");
    expect(final).not.toHaveProperty("reasoning");
  });

  it("tolerates null entries in the use chain", async () => {
    const request = { ...base, reasoning: { effort: "low" as const } };
    const provider = {
      name: "chat", apiKey: "test-key", models: [base.model], baseUrl: "https://example.com/v1/chat/completions",
      transformer: { use: [null, chat, undefined] },
    } as any;
    expect(await chat.transformRequestIn(request, provider)).toEqual({ ...base, reasoning_effort: "low" });
  });

  it("stays mutually exclusive with a prepended defaultthinking", async () => {
    const dt = new DefaultThinkingTransformer({ level: "high" });
    const provider = {
      name: "chat", apiKey: "test-key", models: [base.model], baseUrl: "https://example.com/v1/chat/completions",
      transformer: { use: [dt, chat] },
    } as LLMProvider;
    // Client intent present: defaultthinking is a no-op, OpenAI maps.
    const withIntent = { ...base, reasoning: { effort: "low" as const } };
    const a: any = await dt.transformRequestIn(withIntent, provider);
    expect(a.reasoning).toEqual({ effort: "low" });
    expect(await chat.transformRequestIn(a, provider)).toEqual({ ...base, reasoning_effort: "low" });
    // No client intent: defaultthinking injects the native field, OpenAI is a no-op.
    const b: any = await dt.transformRequestIn({ ...base }, provider);
    expect(b.reasoning_effort).toBe("high");
    expect(await chat.transformRequestIn(b, provider)).toBe(b);
  });

  it("pins empty-string effort with bare enabled to medium", async () => {
    const request = { ...base, reasoning: { enabled: true, effort: "" } } as any;
    expect(await chat.transformRequestIn(request)).toEqual({ ...base, reasoning_effort: "medium" });
  });

  it("does not invent a tier for missing or empty intent", async () => {
    expect(await chat.transformRequestIn(base)).toEqual(base);
    expect(await chat.transformRequestIn({ ...base, reasoning: {} })).toEqual(base);
    expect(await chat.transformRequestIn({ ...base, reasoning: null } as any)).toEqual(base);
  });
});

describe("OpenAI Chat request dispatch", () => {
  let server: Server;
  afterEach(async () => {
    vi.unstubAllGlobals();
    await server?.app.close();
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  it.each([false, true])("converts Messages thinking on the wire (fallback=%s)", async (fallback) => {
    const endpoint = "https://chat.example.com/v1/chat/completions";
    const model = "gpt-6.3-astra";
    const target = { name: "chat", api_base_url: endpoint, api_key: "test-key", models: [model], transformer: { use: ["OpenAI"] } };
    const primary = { ...target, name: "primary", api_base_url: "https://primary.example.com/v1/messages", transformer: { use: ["Anthropic"] } };
    const wire: Record<string, unknown>[] = [];
    const attempts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      attempts.push(String(url));
      if (String(url) === primary.api_base_url) return Response.json({ error: { message: "unavailable" } }, { status: 503 });
      if (String(url) !== endpoint) throw new Error("Unexpected upstream");
      const body = JSON.parse(String(init.body));
      wire.push(body);
      if ("reasoning" in body) {
        return Response.json({ error: { message: "Unknown parameter: 'reasoning'.", param: "reasoning", code: "unknown_parameter" } }, { status: 400 });
      }
      return Response.json({ id: "chatcmpl-test", object: "chat.completion", model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
    });
    server = new Server({ logger: false, useJsonFile: false, useEnvFile: false, useEnvironmentVariables: false,
      initialConfig: {
        providers: [primary, target],
        Router: { default: (fallback ? "primary," : "chat,") + model, enableFallback: fallback },
        fallback: { default: ["chat," + model], think: ["chat," + model] },
      },
    });
    await server.ready();
    await server.registerNamespace("/");
    const res = await server.app.inject({ method: "POST", url: "/v1/messages", payload: {
      model: "ccr-opus", messages: base.messages, max_tokens: 4096, stream: false,
      thinking: { type: "enabled", budget_tokens: 1024 }, output_config: { effort: "max" },
    } });
    expect(attempts).toEqual(fallback ? [primary.api_base_url, primary.api_base_url, endpoint] : [endpoint]);
    expect(res.statusCode, res.body).toBe(200);
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({ model, reasoning_effort: "xhigh", messages: base.messages });
    expect(wire[0]).not.toHaveProperty("reasoning");
  });
});
