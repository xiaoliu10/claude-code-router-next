/**
 * Gemini OAuth (Antigravity) data-plane tests — contract §1.1/§1.2/§1.6.
 *
 * MOVED from the former core test `gemini-oauth-transformer.test.ts` when the
 * provider became a plugin; only import paths changed. Everything upstream is
 * mocked; no real Google endpoint is ever contacted. OAuth constants are only
 * ever exercised through the assembled accessors, and no full client
 * credential literal appears in this file or in src.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiOauthTransformer } from "../src/transformer";
import {
  GEMINI_OAUTH_DATA_PLANE,
  GEMINI_OAUTH_SSE_PATH,
  SKIP_THOUGHT_SIGNATURE,
  antigravityEffortFamily,
  antigravitySessionId,
  antigravityUserAgent,
  applyAntigravityQuirks,
  applyThoughtSignatureSentinel,
  buildCodeAssistEnvelope,
  classifyGeminiOauthError,
  collapseAntigravityModels,
  detectClaudeIdentityMarkers,
  dropSecondAnswers,
  extractValidationUrl,
  fixHistoryEdges,
  pairFunctionTurns,
  splitAntigravityId,
  splitResponseTextTurns,
  stripToolNamespace,
  unwrapCodeAssistFrame,
  type GeminiOauthAuthServiceLike,
} from "../src/protocol";
import type { PluginUnifiedChatRequest } from "../src/core-types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// No test may reach a real upstream.
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network disabled in test"); }));

const stubService = (): GeminiOauthAuthServiceLike & { tokens: string[] } => {
  const svc: any = {
    tokens: [],
    getAccessToken: async () => "live-access-token",
    getProject: async () => "proj-123",
    noteUpstreamError: async (info: any) => { svc.last = info; },
  };
  return svc;
};

const transformer = () => new GeminiOauthTransformer({ authService: stubService() });

const baseRequest = (over: Partial<PluginUnifiedChatRequest> = {}): PluginUnifiedChatRequest =>
  ({
    model: "gemini-3-flash",
    messages: [
      { role: "user", content: "Hello there" },
    ],
    stream: true,
    ...over,
  }) as PluginUnifiedChatRequest;

const sseResponse = (frames: unknown[], contentType = "text/event-stream"): Response => {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": contentType } });
};

const geminiTextChunk = (text: string, extra: any = {}) => ({
  responseId: "resp-1",
  modelVersion: "gemini-3-flash",
  candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", ...extra }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
});

async function readSseData(res: Response): Promise<any[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5).trim()));
}

describe("gemini-oauth envelope shape (contract §1.1)", () => {
  it("wraps the Gemini body in the Code Assist envelope with agent fields", async () => {
    const result = await transformer().transformRequestIn(baseRequest(), {} as any, { req: { body: { stream: true } } } as any);
    const envelope = result.body;
    expect(envelope.model).toBe("gemini-3-flash");
    expect(envelope.project).toBe("proj-123");
    expect(envelope.userAgent).toBe("antigravity");
    expect(envelope.requestType).toBe("agent");
    expect(envelope.requestId).toMatch(/^agent-[A-Za-z0-9_-]{16}$/); // 12 bytes base64url
    expect(envelope.request.contents).toEqual([
      { role: "user", parts: [{ text: "Hello there" }] },
    ]);
    expect(typeof envelope.request.sessionId).toBe("string");
  });

  it("derives a stable sessionId from the first user text (SHA-256, first 8 bytes BE, '-' prefix)", async () => {
    const inner = (followUp: string) => ({
      contents: [
        { role: "user", parts: [{ text: "first user message" }] },
        { role: "model", parts: [{ text: "reply" }] },
        { role: "user", parts: [{ text: followUp }] },
      ],
    });
    const a = antigravitySessionId(inner("second turn"));
    const b = antigravitySessionId(inner("third different turn"));
    expect(a).toMatch(/^-\d+$/);
    expect(b).toMatch(/^-\d+$/);
    expect(a).toBe(b); // stable across the turns of one conversation
    const sum = createHash("sha256").update("first user message", "utf8").digest();
    const expected = `-${(sum.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`;
    expect(a).toBe(expected);
    // random fallback only when there is no user text at all
    expect(antigravitySessionId({ contents: [] })).toMatch(/^-\d+$/);
  });

  it("envelope sessionId uses the inner request's first user text", async () => {
    const envelope = buildCodeAssistEnvelope({
      geminiBody: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
      model: "gemini-3-flash",
      project: "p",
    });
    const sum = createHash("sha256").update("hello", "utf8").digest();
    expect(envelope.request.sessionId).toBe(`-${(sum.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`);
  });
});

describe("gemini-oauth image MIME normalization", () => {
  const WEBP_BASE64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

  it("fills inlineData.mime_type when a unified image only carries a data URL", async () => {
    const request = baseRequest({
      messages: [{
        role: "user",
        content: [{
          type: "image_url",
          image_url: { url: `data:image/webp;charset=utf-8;base64,${WEBP_BASE64}` },
        }],
      }],
    });

    const { body } = await transformer().transformRequestIn(request, {});
    expect(body.request.contents[0].parts[0]).toEqual({
      inlineData: { mime_type: "image/webp", data: WEBP_BASE64 },
    });
    expect(JSON.stringify(body)).not.toContain("data:undefined");
  });

  it("fills file_data.mime_type when an HTTP image has no media_type", async () => {
    const request = baseRequest({
      messages: [{
        role: "user",
        content: [{
          type: "image_url",
          image_url: { url: "https://example.com/image" },
        }],
      }],
    });

    const { body } = await transformer().transformRequestIn(request, {});
    expect(body.request.contents[0].parts[0]).toEqual({
      file_data: { mime_type: "image/png", file_uri: "https://example.com/image" },
    });
  });
});

describe("gemini-oauth search tool ownership", () => {
  it("keeps a schema-bearing web_search as a client function alongside other tools and its history", async () => {
    const search = {
      type: "function", function: {
        name: "web_search", description: "Search using the client provider.",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    };
    const request = baseRequest({ tools: [search, {
      type: "function", function: { name: "read", parameters: { type: "object", properties: {} } },
    }], messages: [
      { role: "user", content: "Search the documentation." },
      { role: "assistant", content: "", tool_calls: [
        { id: "search-1", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "docs" }) } },
      ] },
      { role: "tool", tool_call_id: "search-1", content: "Found the documentation." },
    ] });
    const original = structuredClone(request);
    const { body } = await transformer().transformRequestIn(request, {});
    const declarations = body.request.tools.flatMap((tool: any) => tool.functionDeclarations ?? []);
    expect(declarations.find((tool: any) => tool.name === "web_search")).toEqual({
      name: "web_search", description: search.function.description, parameters: search.function.parameters,
    });
    expect(declarations.map((tool: any) => tool.name)).toEqual(["web_search", "read"]);
    expect(body.request.tools.some((tool: any) => tool.googleSearch)).toBe(false);
    const calls = body.request.contents.flatMap((turn: any) => turn.parts).filter((part: any) => part.functionCall);
    expect(calls[0].functionCall.name).toBe("web_search");
    expect(request).toEqual(original);
  });

  it("preserves schema-less built-in search while treating an empty schema as a client function", async () => {
    const native = await transformer().transformRequestIn(baseRequest({
      tools: [{ type: "function", function: { name: "web_search" } }],
    }), {});
    expect(native.body.request.tools).toEqual([{ googleSearch: {} }]);
    const client = await transformer().transformRequestIn(baseRequest({
      tools: [{ type: "function", function: { name: "web_search", parameters: {} } }],
    }), {});
    expect(client.body.request.tools).toEqual([{ functionDeclarations: [{ name: "web_search", description: undefined, parameters: {} }] }]);
  });
});

describe("gemini-oauth request config: URL + header override order", () => {
  it("targets the fixed data-plane SSE URL and overrides the marker Authorization", async () => {
    const result = await transformer().transformRequestIn(baseRequest(), {} as any, {} as any);
    expect(result.config.url).toBe(`${GEMINI_OAUTH_DATA_PLANE}${GEMINI_OAUTH_SSE_PATH}`);
    expect(result.config.headers.Authorization).toBe("Bearer live-access-token");
    // Pin the exact hub persona on the DATA-PLANE inference header too: a
    // silent revert to an old hub here would re-gate Gemini 4 (magpie #5679),
    // and a shape-only regex would not catch it. The os/arch stay dynamic.
    expect(result.config.headers["User-Agent"]).toBe(`antigravity/hub/2.30.0 ${process.platform === "win32" ? "win32" : process.platform}/${(process.arch as string) === "amd64" ? "x64" : process.arch}`);
    // routes.ts merge order: default first, transformer config spread after → ours wins.
    const merged = { Authorization: "Bearer ccr-managed-gemini-oauth", ...result.config.headers };
    expect(merged.Authorization).toBe("Bearer live-access-token");
    expect(merged.Authorization).not.toContain("ccr-managed-gemini-oauth");
  });

  it("builds the antigravity UA with the documented os/arch mapping and env override", () => {
    expect(antigravityUserAgent()).toBe(`antigravity/hub/2.30.0 ${process.platform === "win32" ? "win32" : process.platform}/${(process.arch as string) === "amd64" ? "x64" : process.arch}`);
    const prev = process.env.GEMINI_OAUTH_ANTIGRAVITY_VERSION;
    process.env.GEMINI_OAUTH_ANTIGRAVITY_VERSION = "9.9.9";
    expect(antigravityUserAgent()).toContain("antigravity/hub/9.9.9 ");
    if (prev === undefined) delete process.env.GEMINI_OAUTH_ANTIGRAVITY_VERSION;
    else process.env.GEMINI_OAUTH_ANTIGRAVITY_VERSION = prev;
  });

  it("throws a clear error when no auth service is wired", async () => {
    const bare = new GeminiOauthTransformer();
    await expect(bare.transformRequestIn(baseRequest(), {} as any, {} as any)).rejects.toThrow(/未初始化/);
  });
});

describe("gemini-oauth SSE unwrap (contract §1.2)", () => {
  it("peels {response} frames and converts them through the existing gemini chain", async () => {
    const upstream = sseResponse([
      { response: geminiTextChunk("Hel") },
      { response: geminiTextChunk("lo", { finishReason: undefined }) },
      { response: { ...geminiTextChunk(""), finishReason: "STOP" } },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any);
    const chunks = await readSseData(res);
    const texts = chunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean);
    expect(texts.join("")).toContain("Hel");
    expect(texts.join("")).toContain("lo");
  });

  it("emits trailing usageMetadata (including cachedContentTokenCount) and finish_reason on empty-text stop frames", async () => {
    const upstream = sseResponse([
      {
        response: {
          responseId: "resp-cache-1",
          modelVersion: "gemini-4-argon-high",
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { id: "call-1", name: "read", args: { path: "a.ts" } },
                    thoughtSignature: "c2lnMTIz",
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 88817, candidatesTokenCount: 23, totalTokenCount: 88840 },
        },
      },
      {
        response: {
          responseId: "resp-cache-1",
          modelVersion: "gemini-4-argon-high",
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "" }] } }],
          usageMetadata: {
            promptTokenCount: 93116,
            candidatesTokenCount: 29,
            totalTokenCount: 93145,
            cachedContentTokenCount: 91067,
            thoughtsTokenCount: 46,
          },
        },
      },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any);
    const chunks = await readSseData(res);
    const tail = chunks.at(-1);
    expect(tail.choices).toEqual([
      { delta: {}, finish_reason: "stop", index: 2, logprobs: null },
    ]);
    expect(tail.usage).toEqual({
      prompt_tokens: 93116,
      completion_tokens: 29,
      total_tokens: 93145,
      prompt_tokens_details: { cached_tokens: 91067 },
      output_tokens_details: { reasoning_tokens: 46 },
    });
  });

  it("flushes buffered Gemini-3 content with usage frames inserted mid-stream before the signature frame", async () => {
    // gemini-3 models buffer text until a thoughtSignature frame arrives; a
    // usageMetadata frame can land in between and must not be dropped.
    const upstream = sseResponse([
      {
        response: {
          responseId: "resp-buffer-1",
          modelVersion: "gemini-3-flash",
          candidates: [
            {
              content: { parts: [{ text: "reasoning…", thought: true }, { text: "part" }] },
              finishReason: null,
            },
          ],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10, totalTokenCount: 1010, cachedContentTokenCount: 800 },
        },
      },
      {
        response: {
          responseId: "resp-buffer-1",
          modelVersion: "gemini-3-flash",
          candidates: [{ content: { parts: [{ thoughtSignature: "sig-1" }] } }],
        },
      },
      {
        response: {
          responseId: "resp-buffer-1",
          modelVersion: "gemini-3-flash",
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "" }] } }],
          usageMetadata: { promptTokenCount: 1100, candidatesTokenCount: 12, totalTokenCount: 1112, cachedContentTokenCount: 900, thoughtsTokenCount: 4 },
        },
      },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any);
    const chunks = await readSseData(res);
    const usageChunks = chunks.filter((c) => c.usage);
    expect(usageChunks).toHaveLength(2);
    expect(usageChunks[0].choices).toEqual([]);
    expect(usageChunks[0].usage.prompt_tokens_details.cached_tokens).toBe(800);
    const contents = chunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean);
    expect(contents.join("")).toBe("part");
    const signatureChunks = chunks.filter((c) => c.choices?.[0]?.delta?.thinking?.signature === "sig-1");
    expect(signatureChunks).toHaveLength(1);
    const tail = chunks.at(-1);
    expect(tail.usage.prompt_tokens_details.cached_tokens).toBe(900);
    expect(tail.choices[0].finish_reason).toBe("stop");
  });

  it("emits trailing usageMetadata on text turns and candidates-less final usage frames", async () => {
    const upstream = sseResponse([
      {
        response: {
          responseId: "resp-cache-2",
          modelVersion: "gemini-4-argon-high",
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
          usageMetadata: { promptTokenCount: 88828, candidatesTokenCount: 1, totalTokenCount: 88829 },
        },
      },
      {
        response: {
          responseId: "resp-cache-2",
          modelVersion: "gemini-4-argon-high",
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "" }] } }],
        },
      },
      {
        response: {
          responseId: "resp-cache-2",
          modelVersion: "gemini-4-argon-high",
          usageMetadata: {
            promptTokenCount: 93073,
            candidatesTokenCount: 5,
            totalTokenCount: 93078,
            cachedContentTokenCount: 22207,
          },
        },
      },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any);
    const chunks = await readSseData(res);
    expect(chunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean).join("")).toBe("OK");
    expect(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop" && !c.usage)).toBe(true);
    const tail = chunks.at(-1);
    expect(tail.choices).toEqual([]);
    expect(tail.usage.prompt_tokens_details.cached_tokens).toBe(22207);
  });

  it("throws a classified error when the first frame is an error envelope", async () => {
    const upstream = sseResponse([{ error: { message: "Resource has been exhausted" } }]);
    await expect(
      transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any)
    ).rejects.toMatchObject({ code: "gemini_oauth_quota_exceeded" });
  });

  it("aggregates the always-streaming upstream into one completion for non-stream clients", async () => {
    const upstream = sseResponse([
      { response: geminiTextChunk("He") },
      { response: { responseId: "resp-1", modelVersion: "gemini-3-flash", candidates: [{ content: { parts: [{ text: "y" }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } } },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: false } as any);
    const json: any = await res.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("Hey");
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.usage.prompt_tokens).toBe(3);
  });

  it("aggregated non-stream requests surface upstream error frames as classified throws", async () => {
    const upstream = sseResponse([
      { response: geminiTextChunk("par") },
      { error: { message: "Resource has been exhausted" } },
    ]);
    await expect(
      transformer().transformResponseOut(upstream, { geminiOauthClientStream: false } as any)
    ).rejects.toMatchObject({ code: "gemini_oauth_quota_exceeded" });
  });

  it("strips the default_api: namespace from function call names (magpie toolOfCall)", async () => {
    expect(stripToolNamespace("default_api:bash")).toBe("bash");
    expect(stripToolNamespace("default_api.read_file")).toBe("read_file");
    expect(stripToolNamespace("my_tool")).toBe("my_tool");
    const upstream = sseResponse([
      {
        response: {
          responseId: "resp-2",
          modelVersion: "gemini-3-flash",
          candidates: [{ content: { parts: [{ functionCall: { id: "c1", name: "default_api:bash", args: { command: "ls" } } }] } }],
        },
      },
    ]);
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: false } as any);
    const json: any = await res.json();
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("bash");
  });

  it("handles a 200 JSON hidden-error body by classifying it", async () => {
    const upstream = new Response(JSON.stringify({ error: { message: "Resource has been exhausted" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    await expect(transformer().transformResponseOut(upstream, {} as any)).rejects.toMatchObject({
      code: "gemini_oauth_quota_exceeded",
    });
  });

  it("treats an empty SSE body as an upstream error, not a success", async () => {
    const upstream = new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    await expect(transformer().transformResponseOut(upstream, {} as any)).rejects.toMatchObject({
      code: "gemini_oauth_upstream_error",
    });
  });
});

describe("gemini-oauth content-sniff defence (missing Content-Type)", () => {
  // Production: the undici ProxyAgent path intermittently drops Content-Type on
  // a 200 SSE reply, so the reply must be recognized from its first bytes —
  // never passed through as an opaque body (the empty-answer-guard incident).
  const envelopeFrames = () => [
    { response: geminiTextChunk("Hel") },
    { response: geminiTextChunk("lo", { finishReason: undefined }) },
  ];
  /** A 200 reply with NO headers at all (Uint8Array bodies carry no implicit
   *  content-type), exactly the wire shape a header-stripping proxy produces. */
  const untyped = (frames: unknown[]): Response =>
    new Response(new TextEncoder().encode(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")), { status: 200 });

  it("unwraps an untyped 200 SSE reply into Anthropic SSE for a streaming client", async () => {
    const upstream = untyped(envelopeFrames());
    expect(upstream.headers.get("content-type")).toBeNull();
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: true } as any);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const chunks = await readSseData(res);
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean).join("");
    expect(text).toBe("Hello");
  });

  it("aggregates an untyped 200 SSE reply into one completion for a non-stream client", async () => {
    const res = await transformer().transformResponseOut(
      untyped(envelopeFrames()),
      { geminiOauthClientStream: false } as any,
    );
    const json: any = await res.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("Hello");
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it("still classifies an untyped 200 JSON hidden-error envelope", async () => {
    const upstream = new Response(
      new TextEncoder().encode(JSON.stringify({ error: { message: "Resource has been exhausted" } })),
      { status: 200 },
    );
    await expect(transformer().transformResponseOut(upstream, {} as any)).rejects.toMatchObject({
      code: "gemini_oauth_quota_exceeded",
    });
  });

  it("replays every buffered and streamed byte for an untyped non-SSE body without inventing a content type", async () => {
    const original = `plain bytes\nsecond line\n${"x".repeat(8 * 1024)}`;
    const upstream = new Response(new TextEncoder().encode(original), { status: 200 });
    const res = await transformer().transformResponseOut(upstream, {} as any);
    expect(res.headers.get("content-type")).toBeNull();
    expect(await res.text()).toBe(original);
  });

  it("recognizes an event-first untyped SSE reply as SSE", async () => {
    const body = `event: chunk\n` + envelopeFrames().map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
    const upstream = new Response(new TextEncoder().encode(body), { status: 200 });
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: false } as any);
    const json: any = await res.json();
    expect(json.choices[0].message.content).toBe("Hello");
  });

  it("recognizes a comment-heartbeat-first untyped SSE reply as SSE", async () => {
    const body = `: ping\n\n` + envelopeFrames().map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
    const upstream = new Response(new TextEncoder().encode(body), { status: 200 });
    const res = await transformer().transformResponseOut(upstream, { geminiOauthClientStream: false } as any);
    const json: any = await res.json();
    expect(json.choices[0].message.content).toBe("Hello");
  });

  it("notes account recovery once a frame carries real output", async () => {
    const svc: any = stubService();
    svc.successes = 0;
    svc.noteRequestSuccess = async () => { svc.successes += 1; };
    const res = await new GeminiOauthTransformer({ authService: svc }).transformResponseOut(
      untyped(envelopeFrames()),
      { geminiOauthClientStream: true } as any,
    );
    await readSseData(res);
    expect(svc.successes).toBe(1);
  });

  it("does not note recovery for thinking-only output", async () => {
    const svc: any = stubService();
    svc.successes = 0;
    svc.noteRequestSuccess = async () => { svc.successes += 1; };
    const thinkingOnly = [{ response: { responseId: "r", modelVersion: "gemini-3-flash", candidates: [{ content: { parts: [{ text: "hmm", thought: true }] } }] } }];
    const res = await new GeminiOauthTransformer({ authService: svc }).transformResponseOut(
      untyped(thinkingOnly),
      { geminiOauthClientStream: true } as any,
    );
    await readSseData(res);
    expect(svc.successes).toBe(0);
  });
});

describe("gemini-oauth body quirks (magpie codeassist.go, one test per patch)", () => {
  it("adds the skip_thought_signature_validator sentinel to unsigned legacy model calls", () => {
    const body = {
      contents: [
        { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] },
      ],
    };
    applyThoughtSignatureSentinel(body, "gemini-2.5-pro");
    expect((body.contents[0].parts[0] as any).thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
    // ...and to a Claude model's calls (magpie case claude).
    const body2 = {
      contents: [
        { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] },
      ],
    };
    applyThoughtSignatureSentinel(body2, "claude-sonnet-4-6");
    expect((body2.contents[0].parts[0] as any).thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
  });

  it.each(["gemini-3-flash", "gemini-4-argon", "gemini-4-hydrogen"])(
    "preserves decodable signatures and repairs unsigned or non-base64 calls for %s",
    (model) => {
      const signed = { functionCall: { id: "c1", name: "t", args: {} }, thoughtSignature: "real-sig" };
      const unsigned = { functionCall: { id: "c2", name: "t", args: {} } };
      const emptySignature = { functionCall: { id: "c3", name: "t", args: {} }, thoughtSignature: "" };
      const fabricatedCcr = { functionCall: { id: "c4", name: "t", args: {} }, thoughtSignature: "ccr_1794539565734" };
      const fabricatedRs = { functionCall: { id: "c5", name: "t", args: {} }, thoughtSignature: "rs_045a9ed30cdae06a2537de87e6b27ceef678cd011d2167cf6d" };
      const foreignGlm = { functionCall: { id: "c6", name: "t", args: {} }, thoughtSignature: "abcdef0123456789abcdef01" };
      const decodableMarker = { functionCall: { id: "c7", name: "t", args: {} }, thoughtSignature: "ccr_test" };
      const nativePadded = { functionCall: { id: "c8", name: "t", args: {} }, thoughtSignature: Buffer.alloc(256, 17).toString("base64") };
      const text = { text: "tool calls follow", thoughtSignature: "text-sig" };
      const poisonedText = { text: "carry fabricated marker", thoughtSignature: "ccr_1234567890123" };
      const decodableForeignText = { text: "carry decodable marker", thoughtSignature: "EjRWeJq83vEi" };
      const foreignGlmText = { text: "foreign text", thoughtSignature: "ABCDEF0123456789ABCDEF01" };
      const response = { functionResponse: { id: "c2", name: "t", response: { result: "OK" } } };
      const body = { contents: [
        { role: "model", parts: [text, signed, unsigned, emptySignature, fabricatedCcr, fabricatedRs, foreignGlm, decodableMarker, nativePadded, poisonedText, decodableForeignText, foreignGlmText] },
        { role: "user", parts: [response] },
      ] };
      applyThoughtSignatureSentinel(body, model);
      expect(signed.thoughtSignature).toBe("real-sig");
      expect(unsigned).toHaveProperty("thoughtSignature", SKIP_THOUGHT_SIGNATURE);
      expect(emptySignature.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(fabricatedCcr.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(fabricatedRs.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(foreignGlm.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(decodableMarker.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(nativePadded.thoughtSignature).toBe(Buffer.alloc(256, 17).toString("base64"));
      expect(foreignGlmText).not.toHaveProperty("thoughtSignature");
      expect(text).toEqual({ text: "tool calls follow", thoughtSignature: "text-sig" });
      expect(poisonedText).not.toHaveProperty("thoughtSignature");
      expect(decodableForeignText).toEqual({ text: "carry decodable marker", thoughtSignature: "EjRWeJq83vEi" });
      expect(response).not.toHaveProperty("thoughtSignature");
      const repaired = structuredClone(body);
      applyThoughtSignatureSentinel(body, model);
      expect(body).toEqual(repaired);
    },
  );

  it.each(["abcd=", "abc==", "ab=", 42, { signature: "opaque" }])(
    "repairs malformed client signatures before the TYPE_BYTES boundary: %j",
    (signature) => {
      const call = { functionCall: { name: "read", args: {} }, thoughtSignature: signature };
      const text = { text: "history", thoughtSignature: signature };
      applyThoughtSignatureSentinel({ contents: [{ role: "model", parts: [call, text] }] }, "gemini-4-argon");
      expect(call.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(text).not.toHaveProperty("thoughtSignature");
    },
  );

  it.each(["YWJj", "YWI", "YWI=", "YQ", "YQ==", "--__"])(
    "preserves standard or URL-safe base64 with valid optional padding: %s",
    (signature) => {
      const part = { functionCall: { name: "read", args: {} }, thoughtSignature: signature };
      applyThoughtSignatureSentinel({ contents: [{ role: "model", parts: [part] }] }, "gemini-4-argon");
      expect(part.thoughtSignature).toBe(signature);
    },
  );

  it.each(["gemini-3-flash", "gemini-4-argon", "gemini-4-hydrogen"])(
    "converts cross-model tool history for %s without changing the client messages",
    async (model) => {
      const request = baseRequest({ model, messages: [
        { role: "user", content: "Get both values." },
        { role: "assistant", content: "", tool_calls: [
          { id: "c1", type: "function", function: { name: "get_value", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "get_value", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "c1", content: "first" },
        { role: "tool", tool_call_id: "c2", content: "second" },
        { role: "assistant", content: "", thinking: { content: "", signature: "real-sig" }, tool_calls: [
          { id: "c3", type: "function", function: { name: "get_value", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "c3", content: "third" },
        { role: "assistant", content: "wrapped up", thinking: { content: "note", signature: "ccr_1794539565734" } },
      ] });
      const original = structuredClone(request);
      const { body } = await transformer().transformRequestIn(request, {});
      const calls = body.request.contents.flatMap((turn: any) => turn.parts).filter((part: any) => part.functionCall);
      expect(calls.map((part: any) => [part.functionCall.id, part.thoughtSignature])).toEqual([
        ["c1", SKIP_THOUGHT_SIGNATURE], ["c2", SKIP_THOUGHT_SIGNATURE], ["c3", "real-sig"],
      ]);
      const wrappedUp = body.request.contents.flatMap((turn: any) => turn.parts).find((part: any) => part.text === "wrapped up");
      expect(wrappedUp).not.toHaveProperty("thoughtSignature");
      expect(request).toEqual(original);
    },
  );

  it("pairs unanswered function calls with a synthetic result (magpie pairFunctionTurns)", () => {
    const contents = [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { id: "c1", name: "tool_a", args: {} } }, { functionCall: { id: "c2", name: "tool_b", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "tool_a", response: { result: "done" } } }, { text: "thanks" }] },
    ];
    const fixed = pairFunctionTurns(structuredClone(contents));
    // c2 was never answered: a synthetic response appears in the following user turn…
    const nextUser = fixed[2];
    expect(nextUser.parts[0].functionResponse.response.result).toBe("[The result of this tool call is unavailable: the turn was interrupted.]");
    expect(nextUser.parts[0].functionResponse.id).toBe("c2");
    // …or in a user turn of its own when the next turn holds no responses.
    const orphan = [
      { role: "model", parts: [{ functionCall: { id: "c9", name: "tool_x", args: {} } }] },
      { role: "user", parts: [{ text: "hi" }] },
    ];
    const fixedOrphan = pairFunctionTurns(structuredCopy(orphan));
    expect(fixedOrphan.length).toBe(3);
    expect(fixedOrphan[1].role).toBe("user");
    expect(fixedOrphan[1].parts[0].functionResponse.id).toBe("c9");
  });

  it("drops a second answer for the same call (magpie dropSecondAnswers)", () => {
    const contents = [
      { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response: { result: "first" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response: { result: "dup" } } }] },
    ];
    const fixed = dropSecondAnswers(structuredCopy(contents));
    const responses = fixed.flatMap((t: any) => t.parts).filter((p: any) => p.functionResponse);
    expect(responses).toHaveLength(1);
    expect(responses[0].functionResponse.response.result).toBe("first");
  });

  it("lets a re-issued call take its own answer", () => {
    const contents = [
      { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response: { result: "first" } } }] },
      { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response: { result: "second" } } }] },
    ];
    const fixed = dropSecondAnswers(structuredCopy(contents));
    const responses = fixed.flatMap((t: any) => t.parts).filter((p: any) => p.functionResponse);
    expect(responses).toHaveLength(2);
  });

  it("splits user text out of a functionResponse turn (magpie L305-330)", () => {
    const contents = [
      { role: "user", parts: [{ functionResponse: { name: "t", response: { result: "r" } } }, { text: "and also" }] },
    ];
    const fixed = splitResponseTextTurns(structuredCopy(contents));
    expect(fixed).toHaveLength(2);
    expect(fixed[0].parts[0].functionResponse).toBeDefined();
    expect(fixed[1].parts[0].text).toBe("and also");
  });

  it("prepends a user turn when history opens with a model turn (magpie L317-323)", () => {
    const fixed = fixHistoryEdges([{ role: "model", parts: [{ text: "earlier" }] }, { role: "user", parts: [{ text: "hi" }] }]);
    expect(fixed[0].role).toBe("user");
    expect(fixed[0].parts[0].text).toBe("[Continuing from previous AI thoughts...]");
  });

  it("appends a user turn when history ends with a model turn (magpie L324-330)", () => {
    const fixed = fixHistoryEdges([{ role: "user", parts: [{ text: "hi" }] }, { role: "model", parts: [{ text: "cut off" }] }]);
    expect(fixed[fixed.length - 1].role).toBe("user");
    expect(fixed[fixed.length - 1].parts[0].text).toBe("Continue.");
  });

  it("converts function declarations to antigravity `parameters` with a plain schema", () => {
    const body: any = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "write",
              description: "w",
              parametersJsonSchema: {
                type: "object",
                properties: { path: { type: "string" }, count: { type: ["integer", "null"] } },
                required: ["path", "missing"],
              },
            },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: "auto" } },
    };
    applyAntigravityQuirks(body, "gemini-3-flash");
    const decl = body.tools[0].functionDeclarations[0];
    expect(decl.parametersJsonSchema).toBeUndefined();
    // magpie plainSchema passes type keywords through as sent and keeps the
    // required names that exist among the properties.
    expect(decl.parameters).toEqual({
      type: "object",
      properties: { path: { type: "string" }, count: { type: "integer", nullable: true } },
      required: ["path"],
    });
    expect(body.toolConfig.functionCallingConfig.mode).toBe("AUTO");
  });

  it("upgrades named/required tool choices and sets VALIDATED for Claude models", () => {
    const claude: any = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{ functionDeclarations: [{ name: "t", parametersJsonSchema: { type: "object", properties: {} } }] }],
      toolConfig: { functionCallingConfig: { mode: "any" } },
      generationConfig: {},
    };
    applyAntigravityQuirks(claude, "claude-sonnet-4-6", 4096);
    expect(claude.toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
    expect(claude.generationConfig.maxOutputTokens).toBe(4096);
  });
});

describe("gemini-oauth SSE frame primitives", () => {
  it("unwrapCodeAssistFrame handles all three frame shapes", () => {
    expect(unwrapCodeAssistFrame('{"response":{"candidates":[]}}').response).toEqual({ candidates: [] });
    expect(unwrapCodeAssistFrame('{"error":{"message":"boom"}}').error?.message).toBe("boom");
    expect(unwrapCodeAssistFrame('{"candidates":[]}').response).toEqual({ candidates: [] }); // bare chunk passthrough
    expect(unwrapCodeAssistFrame("not json").malformed).toBeDefined();
  });
});

describe("gemini-oauth error taxonomy (contract §1.6, line by line)", () => {
  const identitySystem = "You are a Claude agent, built on Anthropic's Claude Agent SDK";

  it("classifies a 429 carrying Claude identity markers as identity-blocked (not a quota problem)", () => {
    expect(detectClaudeIdentityMarkers(identitySystem)).toBe(true);
    expect(detectClaudeIdentityMarkers("x-anthropic-billing-header: heavy")).toBe(true);
    expect(detectClaudeIdentityMarkers("harmless system prompt")).toBe(false);
    const info = classifyGeminiOauthError({
      status: 429,
      message: "Resource has been exhausted",
      systemText: identitySystem,
    });
    expect(info.code).toBe("gemini_oauth_identity_blocked");
    expect(info.httpStatus).toBe(400); // 400 semantics: agents must not retry as-is
    expect(info.cooldownMs).toBe(6 * 60 * 60 * 1000);
    expect(info.message).toMatch(/不是额度问题/);
  });

  it("classifies a 429 without identity markers as quota exceeded (15min default)", () => {
    const info = classifyGeminiOauthError({ status: 429, message: "Resource has been exhausted", systemText: "neutral" });
    expect(info.code).toBe("gemini_oauth_quota_exceeded");
    expect(info.cooldownMs).toBe(15 * 60 * 1000);
  });

  it("uses a parsed reset time for quota cooldowns when the message carries one", () => {
    const info = classifyGeminiOauthError({ status: 429, message: "Your quota will reset after 2h" });
    expect(info.code).toBe("gemini_oauth_quota_exceeded");
    expect(info.cooldownMs).toBe(2 * 60 * 60 * 1000);
  });

  it("classifies 403 VALIDATION_REQUIRED and preserves the validation_url", () => {
    const info = classifyGeminiOauthError({
      status: 403,
      body: {
        error: {
          message: "Verify your account to continue.",
          details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: "https://verify.example/abc" } }],
        },
      },
    });
    expect(info.code).toBe("gemini_oauth_validation_required");
    expect(info.cooldownMs).toBe(30 * 60 * 1000);
    expect(info.validationUrl).toBe("https://verify.example/abc");
    expect(JSON.stringify(info)).not.toMatch(/token/i);
  });

  it("accepts validationUrl spelled in camelCase and google.rpc.Help links", () => {
    expect(extractValidationUrl({ error: { details: [{ reason: "VALIDATION_REQUIRED", metadata: { validationUrl: "https://v.example/x" } }] } }).validationUrl).toBe("https://v.example/x");
    expect(extractValidationUrl({ error: { details: [{ reason: "VALIDATION_REQUIRED", links: [{ url: "https://help.example/y" }] }] } }).validationUrl).toBe("https://help.example/y");
    // A non-https link is dropped, never propagated.
    expect(extractValidationUrl({ error: { details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: "http://evil.example" } }] } }).validationUrl).toBeUndefined();
  });

  it("classifies a 401 (after one refresh retry) as reauth required and parks the account", () => {
    const info = classifyGeminiOauthError({ status: 401, message: "Unauthorized" });
    expect(info.code).toBe("gemini_oauth_reauth_required");
    // Waiting cannot fix an expired login, but the cooldown is what stops the
    // background recovery probe from spending a real request on this account
    // every probe interval. Previously undefined, which left isAccountCooling()
    // false and the probe looping against a dead token.
    expect(info.cooldownMs).toBe(60 * 60 * 1000);
  });

  it("classifies SSE error-frame text that matches no other row as upstream_error, message passed through", () => {
    const info = classifyGeminiOauthError({ message: "Something oddly specific went wrong" });
    expect(info.code).toBe("gemini_oauth_upstream_error");
    expect(info.message).toBe("Something oddly specific went wrong");
  });

  it("recognizes the fake-429 wording on an SSE error frame with identity context", () => {
    const info = classifyGeminiOauthError({
      message: "Resource has been exhausted (e.g. check quota).",
      systemText: "x-anthropic-billing-header: 1",
    });
    expect(info.code).toBe("gemini_oauth_identity_blocked");
  });

  it("marks network/5xx failures transient (single retry then rethrow is the caller's policy)", () => {
    expect(classifyGeminiOauthError({ status: 503, message: "upstream" }).code).toBe("gemini_oauth_transient");
    expect(classifyGeminiOauthError({ status: 503, message: "x" }).retryable).toBe(true);
    expect(classifyGeminiOauthError({ status: 500, message: "x" }).retryable).toBe(true);
  });

  it("model-family folding follows magpie antigravity_models.go", () => {
    expect(splitAntigravityId("gemini-3.7-flash-low")).toEqual({ family: "gemini-3.7-flash", effort: "low" });
    expect(splitAntigravityId("gemini-3.5-flash-extra-low")).toEqual({ family: "gemini-3.5-flash", effort: "minimal" });
    expect(splitAntigravityId("gemini-3-flash")).toEqual({ family: "gemini-3-flash", effort: "" });
    expect(antigravityEffortFamily("claude-opus-4-6-thinking")).toBe("claude-opus-4-6-thinking"); // "-thinking" is not an effort word
    const collapsed = collapseAntigravityModels([
      { id: "gemini-3.7-flash-low", name: "Gemini 3.7 Flash (Low)", picker: 1 },
      { id: "gemini-3.7-flash-high", name: "Gemini 3.7 Flash (High)", picker: 2 },
      { id: "gemini-3-flash", name: "Gemini 3 Flash", picker: 3 },
    ]);
    expect(collapsed.map((m) => m.id)).toEqual(["gemini-3.7-flash", "gemini-3-flash"]);
    const family = collapsed[0];
    expect(family.name).toBe("Gemini 3.7 Flash");
    expect(family.context).toBeUndefined();
  });
});

function structuredCopy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}
