import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Server from "../server";
import { registerRequestPipeline, createCcrPreHandlerCallbacks } from "../ccr/request-pipeline";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { getHealthStore } from "../services/provider-health";
import { resetFallbackPromotionStore } from "../utils/fallback-promotion";
import { AnthropicTransformer } from "../transformer/anthropic.transformer";
import * as usageStore from "../ccr/usage-store";

/**
 * Two production regressions meet in this file, and they pull in opposite
 * directions, so both boundaries are pinned here.
 *
 * 2026-11-10: an answer the client fully received was still judged failed
 * because the upstream appended a stray error frame after the turn had already
 * finished. That kept healthy provider cards permanently red and paid a retry
 * wait on every successful turn. Fix: the transformer stamps
 * req.contentDelivered, and an SSE error alone no longer means failure.
 *
 * 2026-12-23: the same rule swallowed a genuinely truncated turn. A Codex
 * subscription stream emitted text and then `response.failed` ("currently
 * overloaded") with no terminal finish at all. Content had been delivered, so
 * the request was booked as a SUCCESS — with no confirmable input tokens — and
 * the daily usage chart blanked its input/total columns for the whole day.
 *
 * The discriminator is the upstream's OWN terminal signal, not delivery:
 * a real finish_reason or an explicit [DONE] before the error frame means the
 * answer completed (late error = noise); an error frame with no such signal
 * ENDED the stream, so the turn is partial and must be recorded as a failure.
 * req.sseErrorAfterCleanFinish carries that verdict to the onResponse hook.
 *
 * Also pinned: the empty-answer boundary (a stream with zero content blocks is
 * still a failure), the fact that a recorded failure never re-sends the request
 * the client is already reading, and that a transformer-synthesised input
 * estimate is labelled as estimated instead of posing as provider-reported usage.
 */

const enc = new TextEncoder();
const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function makeTransformer(): AnthropicTransformer {
  const t = new AnthropicTransformer();
  t.logger = noopLogger as any;
  return t;
}

/** OpenAI chat-completions SSE body (optionally split across network chunks). */
function chatSse(chunks: object[], splitPerEvent = false): Response {
  const frames = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (splitPerEvent) {
        for (const frame of frames) controller.enqueue(enc.encode(frame));
      } else {
        controller.enqueue(enc.encode(frames.join("") + "data: [DONE]\n\n"));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

interface SseEvent {
  event: string;
  data: any;
}

async function collectSse(response: Response): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";
    for (const block of blocks) {
      let event = "";
      let dataLine = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7).trim();
        else if (line.startsWith("data: ")) dataLine = line.slice(6);
      }
      if (event && dataLine) {
        try {
          out.push({ event, data: JSON.parse(dataLine) });
        } catch {
          // ignore non-JSON data lines
        }
      }
    }
  }
  return out;
}

describe("AnthropicTransformer content-delivery marker (unit)", () => {
  it("marks contentDelivered when text content is forwarded, even with a mid-stream error frame", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { id: "c1", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] },
      { error: { type: "server_error", message: "upstream exploded mid-stream" } },
    ]);
    const req: any = { id: "req-1", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    // The error is recorded for usage tracking...
    expect(req.sseError).toBeDefined();
    // ...but the content block that reached the client is recorded too.
    expect(req.contentDelivered).toBe(true);
    // The error frame arrived BEFORE any terminal signal, so this turn was cut
    // short: the verdict handed to the onResponse hook is "truncated".
    expect(req.sseErrorAfterCleanFinish).toBe(false);

    const texts = events
      .filter((e) => e.event === "content_block_delta")
      .map((e) => e.data.delta?.text)
      .join("");
    expect(texts).toBe("hello");
    expect(events.some((e) => e.event === "error")).toBe(true);
  });

  it("does NOT mark contentDelivered for an error-only stream (empty-answer boundary)", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { error: { type: "server_error", message: "upstream exploded immediately" } },
    ]);
    const req: any = { id: "req-2", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    expect(req.sseError).toBeDefined();
    expect(req.contentDelivered).not.toBe(true);
    // No content block was ever emitted.
    expect(events.some((e) => e.event.startsWith("content_block_"))).toBe(false);
  });

  it("does NOT mark contentDelivered for a 200 stream with zero content blocks", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c3", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { id: "c3", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);
    const req: any = { id: "req-3", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    // Lifecycle frames were emitted (message_start/message_delta/message_stop),
    // but no content block: the empty-answer judgement must still see this as
    // an empty turn.
    expect(events.some((e) => e.event === "message_stop")).toBe(true);
    expect(req.contentDelivered).not.toBe(true);
    expect(req.sseError).toBeUndefined();
  });

  it("marks contentDelivered for tool_use-only output", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      {
        id: "c4",
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "" } }] },
          finish_reason: null,
        }],
      },
      {
        id: "c4",
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"x"}' } }] },
          finish_reason: null,
        }],
      },
      { error: { message: "late error after the tool call" } },
    ]);
    const req: any = { id: "req-4", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    expect(req.contentDelivered).toBe(true);
    expect(events.some((e) => e.event === "content_block_start" && e.data.content_block?.type === "tool_use")).toBe(true);
  });

  it("treats an error frame after a real finish_reason as late noise", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { content: "done and dusted" }, finish_reason: null }] },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { error: { type: "server_error", message: "stray frame after the turn ended" } },
    ]);
    const req: any = { id: "req-5", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    expect(req.sseError).toBeDefined();
    expect(req.contentDelivered).toBe(true);
    // The upstream had already ended the turn, so this is not a truncation.
    expect(req.sseErrorAfterCleanFinish).toBe(true);
    expect(events.some((e) => e.event === "error")).toBe(true);
  });

  it("treats an error frame after [DONE] as late noise", async () => {
    const transformer = makeTransformer();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of [
          `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":null}]}\n\n`,
          "data: [DONE]\n\n",
          `data: {"error":{"type":"server_error","message":"trailing noise"}}\n\n`,
        ]) {
          controller.enqueue(enc.encode(frame));
        }
        controller.close();
      },
    });
    const req: any = { id: "req-6", tokenCount: 10 };

    // The conversion runs lazily on the stream, so drain it before asserting.
    await collectSse(
      await transformer.transformResponseIn(
        new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        { req } as any,
      ),
    );

    expect(req.sseError).toBeDefined();
    expect(req.sseErrorAfterCleanFinish).toBe(true);
  });

  it("never synthesises an end_turn message_delta on top of a truncating error", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { content: "partial answer" }, finish_reason: null }] },
      { error: { type: "server_error", message: "upstream overloaded" } },
    ]);
    const req: any = { id: "req-7", tokenCount: 10 };

    const result = await transformer.transformResponseIn(response, { req } as any);
    const events = await collectSse(result);

    // The partial text still reaches the client — it is never retracted.
    expect(events.some((e) => e.data?.delta?.text === "partial answer")).toBe(true);
    expect(events.some((e) => e.event === "error")).toBe(true);
    // But the stream must not additionally claim the turn ended normally:
    // that fabricated stop_reason (and its invented input count) is what made
    // the truncated row look like a clean, usage-less success.
    expect(events.some((e) => e.event === "message_delta")).toBe(false);
    // message_stop keeps the stream structurally closed.
    expect(events.some((e) => e.event === "message_stop")).toBe(true);
  });

  /**
   * The verdict must stay truncated once an error has ended a turn, even if the
   * upstream later emits its own clean marker followed by another error frame.
   * Without the sticky flag, that second frame is written against the LATE
   * `cleanFinishSeen` and silently upgrades a truncated turn back to a success.
   */
  it("keeps a truncated verdict when a second error follows a later clean marker", async () => {
    const transformer = makeTransformer();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of [
          'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"cut short"},"finish_reason":null}]}\n\n',
          'data: {"error":{"type":"server_error","message":"first failure ended the turn"}}\n\n',
          "data: [DONE]\n\n",
          'data: {"error":{"type":"server_error","message":"late noise after the marker"}}\n\n',
        ]) {
          controller.enqueue(enc.encode(frame));
        }
        controller.close();
      },
    });
    const req: any = { id: "req-17", tokenCount: 10 };

    await collectSse(
      await transformer.transformResponseIn(
        new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        { req } as any,
      ),
    );

    expect(req.sseError).toBeDefined();
    // Sticky: the first error ended the turn, so the verdict stays truncated.
    expect(req.sseErrorAfterCleanFinish).toBe(false);
  });

  it("does not let a previous attempt's error frame decide a clean retry", async () => {
    const transformer = makeTransformer();
    const req: any = { id: "req-10", tokenCount: 10 };

    // Attempt 1: content then a truncating error frame.
    await collectSse(
      await transformer.transformResponseIn(
        chatSse([
          { id: "c1", choices: [{ index: 0, delta: { content: "cut short" }, finish_reason: null }] },
          { error: { type: "server_error", message: "first attempt failed" } },
        ]),
        { req } as any,
      ),
    );
    expect(req.sseError).toBeDefined();
    expect(req.sseErrorAfterCleanFinish).toBe(false);

    // Attempt 2 on the SAME request object: a clean, error-free turn. The
    // stale verdict must be cleared, otherwise the onResponse hook would book
    // the recovered request as truncated.
    await collectSse(
      await transformer.transformResponseIn(
        chatSse([{ id: "c2", choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }] }]),
        { req } as any,
      ),
    );
    expect(req.sseError).toBeUndefined();
    expect(req.sseErrorAfterCleanFinish).toBe(false);
  });

  /**
   * The verdict must be per attempt, not per request. A fallback can move from a
   * converted upstream to a native Anthropic one, whose response is passed
   * through untouched — so the clearing has to happen before that branch, or the
   * previous attempt's error frame would decide a request the fallback completed.
   */
  it("clears the verdict before the native-Anthropic passthrough branch", async () => {
    const transformer = makeTransformer();
    const req: any = { id: "req-12", tokenCount: 10 };

    // Attempt 1: OpenAI-style upstream that truncates with an error frame.
    await collectSse(
      await transformer.transformResponseIn(
        chatSse([
          { id: "c1", choices: [{ index: 0, delta: { content: "cut short" }, finish_reason: null }] },
          { error: { type: "server_error", message: "first attempt failed" } },
        ]),
        { req } as any,
      ),
    );
    expect(req.sseError).toBeDefined();
    expect(req.sseErrorAfterCleanFinish).toBe(false);
    expect(req.inputUsageSynthesized).toBe(true);

    // Attempt 2: a native Anthropic upstream is forwarded without conversion.
    req.isTargetAnthropic = true;
    const anthropicSse = new Response(
      "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const passthrough = await transformer.transformResponseIn(anthropicSse, { req } as any);
    expect(passthrough).toBe(anthropicSse);

    expect(req.sseError).toBeUndefined();
    expect(req.sseErrorAfterCleanFinish).toBe(false);
    expect(req.inputUsageSynthesized).toBe(false);
  });

    /**
   * The `[DONE]` marker does not stop the read loop (a trailing `choices: []`
   * usage chunk must still be picked up), so a late `finish_reason: "error"` can
   * still be processed after the upstream already ended the turn cleanly. Reading
   * that as truncation would re-create the 2026-11-10 shape: a fully delivered
   * answer booked as a failure, reddening a healthy provider.
   */
  it("excuses a late finish_reason \"error\" that follows [DONE]", async () => {
    const transformer = makeTransformer();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of [
          'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"full answer"},"finish_reason":null}]}\n\n',
          "data: [DONE]\n\n",
          'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\n',
        ]) {
          controller.enqueue(enc.encode(frame));
        }
        controller.close();
      },
    });
    const req: any = { id: "req-16", tokenCount: 10 };

    const events = await collectSse(
      await transformer.transformResponseIn(
        new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        { req } as any,
      ),
    );

    expect(req.sseError).toBeDefined();
    expect(req.sseErrorAfterCleanFinish).toBe(true);
    // The client keeps the normal completion the upstream actually signalled...
    expect(events.some((e) => e.event === "message_delta")).toBe(true);
    // ...and a stray signal AFTER that completion must not bolt an error event
    // onto an answer the upstream already finished: the completion stands alone.
    expect(events.some((e) => e.event === "error")).toBe(false);
  });

  /**
   * `inputUsageSynthesized` means "the input counter is the router's estimate".
   * A usage frame that reports ONLY output says nothing about the input side, so
   * it must not clear the marker: otherwise the surviving estimate is recorded as
   * provider-reported usage, which is the exact shape that made an unaccountable
   * row indistinguishable from an accountable one.
   */
  it("does not let an output-only usage frame clear the router-estimate marker", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }] },
      { id: "c1", choices: [], usage: { prompt_tokens: 0, completion_tokens: 5 } },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);
    const req: any = { id: "req-15", tokenCount: 4321 };

    await collectSse(await transformer.transformResponseIn(response, { req } as any));

    expect(req.inputUsageSynthesized).toBe(true);
  });

  /**
   * An upstream that signals failure ONLY through finish_reason (no error object
   * anywhere) still ended the turn. Without this, the verdict criterion would
   * ignore the one terminal signal that shape carries.
   *
   * The wire shape matters as much as the verdict: suppressing the fabricated
   * `end_turn` must not leave a half answer that reads as a clean completion.
   */
  it("treats a bare finish_reason \"error\" as a truncating terminal signal", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { content: "half an answer" }, finish_reason: null }] },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "error" }] },
    ]);
    const req: any = { id: "req-13", tokenCount: 10 };

    const events = await collectSse(await transformer.transformResponseIn(response, { req } as any));

    expect(req.sseError).toBeDefined();
    expect(req.sseErrorAfterCleanFinish).toBe(false);
    // No end_turn may be claimed for a turn the upstream itself called "error".
    expect(events.some((e) => e.event === "message_delta")).toBe(false);
    // ...and the truncation must still be VISIBLE on the wire. Dropping the
    // fabricated stop_reason without any replacement would leave a half answer
    // that reads to the client as an ordinary clean end.
    expect(events.some((e) => e.event === "error")).toBe(true);
  });

  it("does not count a bare finish_reason \"error\" as a clean terminal signal", async () => {
    const transformer = makeTransformer();
    const response = chatSse([
      { id: "c1", choices: [{ index: 0, delta: { content: "half an answer" }, finish_reason: null }] },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "error" }] },
      { error: { type: "server_error", message: "upstream gave up" } },
    ]);
    const req: any = { id: "req-11", tokenCount: 10 };

    await collectSse(await transformer.transformResponseIn(response, { req } as any));

    // finish_reason "error" ends a truncated turn, so it must not upgrade the
    // following error frame into late noise.
    expect(req.sseErrorAfterCleanFinish).toBe(false);
  });

  it("marks a synthesised message_start input as router-derived until real usage arrives", async () => {
    const transformer = makeTransformer();

    // No usage frame anywhere: the only input counter the client sees is the
    // transformer's own tiktoken estimate.
    const estimateOnly: any = { id: "req-8", tokenCount: 4242 };
    await collectSse(
      await transformer.transformResponseIn(
        chatSse([{ id: "c1", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }]),
        { req: estimateOnly } as any,
      ),
    );
    expect(estimateOnly.inputUsageSynthesized).toBe(true);

    // A real upstream usage frame supersedes the estimate.
    const reported: any = { id: "req-9", tokenCount: 4242 };
    await collectSse(
      await transformer.transformResponseIn(
        chatSse([
          { id: "c1", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
          { id: "c1", choices: [], usage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 100 } } },
          { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]),
        { req: reported } as any,
      ),
    );
    expect(reported.inputUsageSynthesized).toBe(false);
  });
});

// --- End-to-end: the onResponse health judgement ---

/**
 * inject() resolves as soon as the client received the full response, but the
 * onResponse hooks (usage record + health judgement) run AFTER that. Tests
 * must await this sentinel hook — registered last, so it fires once every
 * earlier onResponse hook settled — before asserting health-store effects.
 */
function onResponseSentinel(server: any) {
  let resolveDone: (() => void) | undefined;
  server.app.addHook("onResponse", async () => {
    resolveDone?.();
  });
  return {
    arm() {
      return new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
    },
  };
}

interface RuntimeOptions {
  providers?: any[];
  router?: any;
}

async function buildRuntime(options: RuntimeOptions = {}) {
  const config: any = {
    PORT: 0,
    APIKEY: "secret",
    Providers: options.providers ?? [
      {
        name: "primary",
        api_base_url: "https://primary.example/v1/messages",
        api_key: "k1",
        models: ["model-a"],
      },
    ],
    Router: options.router ?? { default: "primary,model-a" },
  };

  const server: any = new Server({
    logger: false,
    useJsonFile: false,
    initialConfig: {
      providers: config.Providers,
      Router: config.Router,
      HOST: "127.0.0.1",
      PORT: 0,
    },
  });
  await server.ready();
  await registerAdminRoutes(server, config);
  registerRequestPipeline(server, config);
  server.ccrPreHandlerCallbacks = createCcrPreHandlerCallbacks(config);
  // Registered AFTER the pipeline hook (so it fires last) but BEFORE ready()
  // (Fastify forbids addHook on a listening instance).
  const sentinel = onResponseSentinel(server);
  await server.registerNamespace("/");
  await server.app.ready();
  return { server, config, sentinel };
}

/**
 * Two-provider routing fixture used by the fallback tests: `primary` fails (or
 * truncates) and `backup` answers. `backup` carries a single native transformer
 * so `shouldBypassTransformers()` is true and the attempt never runs the
 * Anthropic conversion that would otherwise reset the verdict state.
 */
const NATIVE_BACKUP_ROUTING = {
  providers: [
    { name: "primary", api_base_url: "https://primary.example/v1/messages", api_key: "k1", models: ["dead"] },
    {
      name: "backup",
      api_base_url: "https://backup.example/v1/messages",
      api_key: "k2",
      models: ["alive"],
      transformer: { use: ["Anthropic"] },
    },
  ],
  router: {
    enableFallback: true,
    default: "primary,dead",
    fallback: { default: ["backup,alive"] },
  },
};

/** Same chain, but the fallback is converted (no transformer override). */
const CONVERTED_BACKUP_ROUTING = {
  ...NATIVE_BACKUP_ROUTING,
  providers: NATIVE_BACKUP_ROUTING.providers.map((p) =>
    p.name === "backup" ? { ...p, transformer: undefined } : p,
  ),
};

describe("fallback after a truncated attempt (end-to-end)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  /**
   * The verdict state must be cleared at the ATTEMPT boundary, not only inside
   * the Anthropic conversion. A fallback can land on a provider configured with
   * `transformer: { use: ["Anthropic"] }`, which bypasses the conversion
   * altogether — so nothing in that attempt would reset the previous provider's
   * error frame, and a request the fallback completed would be booked as a
   * failure against a healthy provider.
   */
  it("does not judge a bypassing fallback attempt by the previous attempt's error", async () => {
    const called: string[] = [];
    const anthropicAnswer = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"alive","usage":{"input_tokens":11,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"recovered by fallback"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":11,"output_tokens":7}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join("\n");

    globalThis.fetch = vi.fn(async (_url: any) => {
      const host = String(_url);
      if (host.includes("primary")) {
        called.push("primary");
        // An error frame with no content: the conversion records it, and the
        // empty-answer guard sends the request into the fallback chain.
        return chatSse([{ error: { type: "server_error", message: "PRIMARY IS OVERLOADED" } }], true);
      }
      called.push("backup");
      return new Response(anthropicAnswer, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as any;

    const { server, sentinel } = await buildRuntime(NATIVE_BACKUP_ROUTING);
    const startedAt = new Date().toISOString();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    expect(called.some((c) => c === "backup")).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain("recovered by fallback");

    // The attempt that actually served the answer is booked as its own success,
    // with its own usage — not with the previous provider's error.
    const rows = usageStore
      .query({ provider: "backup", startTime: startedAt, pageSize: 50 })
      .records;
    expect(rows.length).toBeGreaterThan(0);
    const row = rows[0];
    expect(row.status).toBe("success");
    expect(row.errorMessage ?? "").not.toContain("PRIMARY IS OVERLOADED");
    expect(row.outputTokens).toBe(7);

    // A healthy fallback provider is not pushed toward the fail pool.
    const state = getHealthStore().getState("backup", "alive");
    expect(state?.failureCount ?? 0).toBe(0);
  });

  /**
   * The mirror case: the FALLBACK is the one that truncates. Its response
   * transformers write the verdict markers to the spread request copy, while the
   * onResponse hook (and therefore the usage row, the health store and the chart
   * sums) reads the original request. Without the adopted-attempt write-back this
   * truncation vanishes and the turn is booked as a clean success.
   */
  /**
   * Chain decision, recorded deliberately: when the ADOPTED fallback truncates
   * after already handing content to the client, the chain does NOT continue to
   * the next fallback. The client is mid-stream, so answering the same request
   * twice is worse than a visibly truncated turn — this is the same "never replay
   * a delivered stream" rule the primary path follows. Pinning it here so a future
   * change cannot quietly start re-answering truncated streams.
   */
  it("does not dispatch a further fallback once the adopted stream delivered content", async () => {
    const called: string[] = [];
    globalThis.fetch = vi.fn(async (_url: any) => {
      const host = String(_url);
      called.push(host.includes("primary") ? "primary" : host.includes("first") ? "first" : "second");
      if (host.includes("primary")) {
        return new Response(JSON.stringify({ error: { message: "PRIMARY DOWN" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (host.includes("first")) {
        return chatSse(
          [
            { id: "f1", choices: [{ index: 0, delta: { content: "first fallback answer" }, finish_reason: null }] },
            { error: { type: "server_error", message: "FIRST FALLBACK TRUNCATED" } },
          ],
          true,
        );
      }
      return chatSse([
        { id: "s1", choices: [{ index: 0, delta: { content: "SECOND SHOULD NOT RUN" }, finish_reason: "stop" }] },
      ]);
    }) as any;

    const { server, sentinel } = await buildRuntime({
      providers: [
        { name: "primary", api_base_url: "https://primary.example/v1/messages", api_key: "k1", models: ["dead"] },
        { name: "first", api_base_url: "https://first.example/v1/messages", api_key: "k2", models: ["alive-a"] },
        { name: "second", api_base_url: "https://second.example/v1/messages", api_key: "k3", models: ["alive-b"] },
      ],
      router: {
        enableFallback: true,
        default: "primary,dead",
        fallback: { default: ["first,alive-a", "second,alive-b"] },
      },
    });
    const startedAt = new Date().toISOString();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    expect(res.payload).toContain("first fallback answer");
    expect(res.payload).not.toContain("SECOND SHOULD NOT RUN");
    expect(called.filter((c) => c === "second")).toEqual([]);

    // The truncated fallback is still booked honestly against itself.
    const rows = usageStore.query({ provider: "first", startTime: startedAt, pageSize: 50 }).records;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].status).toBe("error");
    expect(String(rows[0].errorMessage)).toContain("FIRST FALLBACK TRUNCATED");
  });

  it("records FAILURE when the adopted fallback stream truncates after content", async () => {
    const called: string[] = [];
    globalThis.fetch = vi.fn(async (_url: any) => {
      const host = String(_url);
      if (host.includes("primary")) {
        called.push("primary");
        return new Response(JSON.stringify({ error: { message: "PRIMARY DOWN" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      called.push("backup");
      // Content first (so the answer-validation probe passes and the error frame
      // is never seen before the stream is handed to the client), then a
      // truncating error with no terminal finish at all.
      return chatSse(
        [
          { id: "b1", choices: [{ index: 0, delta: { content: "partial from fallback" }, finish_reason: null }] },
          { error: { type: "server_error", message: "FALLBACK DEGRADED" } },
        ],
        true,
      );
    }) as any;

    const { server, sentinel } = await buildRuntime(CONVERTED_BACKUP_ROUTING);
    const startedAt = new Date().toISOString();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    // primary is retried once on the generic same-model path before the chain
    // moves to the fallback; the fallback itself is dispatched exactly once.
    expect(called.filter((c) => c === "primary").length).toBe(2);
    expect(called.filter((c) => c === "backup")).toEqual(["backup"]);
    expect(res.statusCode).toBe(200);
    // The delivered partial answer is never retracted.
    expect(res.payload).toContain("partial from fallback");

    const rows = usageStore.query({ provider: "backup", startTime: startedAt, pageSize: 50 }).records;
    expect(rows.length).toBeGreaterThan(0);
    const row = rows[0];
    expect(row.status).toBe("error");
    expect(String(row.errorMessage)).toContain("FALLBACK DEGRADED");

    // The degraded fallback is booked against the fallback, so the fail pool can
    // actually see it.
    const state = getHealthStore().getState("backup", "alive");
    expect(state?.failureCount ?? 0).toBeGreaterThan(0);
  });
});

describe("streaming SSE error after delivered content (end-to-end)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    getHealthStore().clear();
    resetFallbackPromotionStore();
  });

  /**
   * Pi-style clients share one usage slot across the conversation, and the slot
   * deliberately survives a request (it is the next turn's context baseline). That
   * makes the truncation verdict load-bearing: a turn that reported no usage must
   * not silently inherit the PREVIOUS turn's counters into an exact, accounted
   * success row, because a single such row fail-closes the whole day's totals.
   */
  it("keeps a truncated turn in a session-scoped conversation out of the exact input accounting", async () => {
    let turn = 0;
    globalThis.fetch = vi.fn(async () => {
      turn += 1;
      if (turn === 1) {
        return chatSse([
          { id: "c1", choices: [{ index: 0, delta: { content: "first answer" }, finish_reason: null }] },
          {
            id: "c1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 4000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1500 } },
          },
        ]);
      }
      // Second turn: content, then a truncating error, and no usage frame at all.
      return chatSse(
        [
          { id: "c2", choices: [{ index: 0, delta: { content: "second answer" }, finish_reason: null }] },
          { error: { type: "server_error", message: "SECOND TURN CUT SHORT" } },
        ],
        true,
      );
    }) as any;

    const { server, sentinel } = await buildRuntime();
    const startedAt = new Date().toISOString();

    const firstHooks = sentinel.arm();
    await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-session-affinity": "sess-pin-1" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "one" }] },
    });
    await firstHooks;

    const secondHooks = sentinel.arm();
    await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-session-affinity": "sess-pin-1" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "two" }] },
    });
    await secondHooks;

    const rows = usageStore
      .query({ provider: "primary", startTime: startedAt, pageSize: 50 })
      .records.filter((r) => r.model === "model-a");
    // newest first
    const [second, first] = rows;
    expect(rows.length).toBeGreaterThanOrEqual(2);

    // Turn 1 is an ordinary accounted success.
    expect(first.status).toBe("success");
    expect(first.effectiveInputTokens).toBe(4000);

    // Turn 2 is judged by its own terminal signal: an error carrying the upstream
    // message, with NO confirmable input, so it is excluded from the exact sums
    // instead of being counted with the previous turn's 4000 tokens.
    expect(second.status).toBe("error");
    expect(String(second.errorMessage)).toContain("SECOND TURN CUT SHORT");
    expect(second.effectiveInputTokens).toBeNull();
  });

  it("records SUCCESS when the error frame arrives after the turn already finished", async () => {
    let fetchCalls = 0;
    // Split per SSE event so the shape matches production: the first network
    // chunk carries message_start, the content follows, the upstream then
    // signals its own terminal finish, and only after that does the stray
    // error frame arrive. The client received the whole answer.
    globalThis.fetch = vi.fn(async () => {
      fetchCalls++;
      return chatSse(
        [
          { id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
          { id: "c1", choices: [{ index: 0, delta: { content: "hello world" }, finish_reason: null }] },
          { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { error: { type: "server_error", message: "upstream exploded mid-stream" } },
        ],
        true
      );
    }) as any;

    const { server, sentinel } = await buildRuntime();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    // The client received the complete answer.
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain("hello world");

    // The production bug: this request was ALSO recorded as a failure, so the
    // provider card stayed red and failureCount climbed on every single turn.
    const state = getHealthStore().getState("primary", "model-a");
    expect(state).toBeUndefined();

    // No retry was paid for a delivered answer.
    expect(fetchCalls).toBe(1);
  });

  it("still records FAILURE when the stream carries an error and no content at all", async () => {
    globalThis.fetch = vi.fn(async () =>
      chatSse([{ error: { type: "server_error", message: "upstream exploded immediately" } }], true)
    ) as any;

    const { server, sentinel } = await buildRuntime();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    // Nothing was delivered: the request must surface as a failure and book it
    // in the health store (the sseError-only path stays intact).
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const state = getHealthStore().getState("primary", "model-a");
    expect(state).toBeDefined();
    expect(state!.failureCount).toBeGreaterThan(0);
  });

  /**
   * The 2026-12-23 production case: text was streamed and then the upstream
   * died. The partial answer stays on the wire (it can no longer be retracted,
   * and re-sending would double-bill), but the turn must be booked as a
   * failure so the provider stops looking healthy and the usage row stops
   * carrying an unconfirmable input count into the daily totals.
   */
  it("records FAILURE for a truncated stream that had already delivered content", async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls++;
      return chatSse(
        [
          { id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
          { id: "c1", choices: [{ index: 0, delta: { content: "partial answer" }, finish_reason: null }] },
          { error: { type: "upstream_error", message: "currently overloaded. Please try again later" } },
        ],
        true
      );
    }) as any;

    const { server, sentinel } = await buildRuntime();
    const startedAt = new Date().toISOString();
    const hooksDone = sentinel.arm();
    const res = await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    // The client still received what was produced.
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain("partial answer");

    // ...and no fabricated end_turn followed the error on the wire.
    expect(res.payload).not.toContain("end_turn");

    // The turn is booked as a failure carrying the upstream error.
    const rows = usageStore
      .query({ provider: "primary", startTime: startedAt, pageSize: 50 })
      .records.filter((r) => r.model === "model-a");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.status === "success")).toBe(false);
    expect(rows.some((r) => String(r.errorMessage).includes("currently overloaded"))).toBe(true);

    // The provider is no longer recorded as healthy.
    const state = getHealthStore().getState("primary", "model-a");
    expect(state).toBeDefined();
    expect(state!.failureCount).toBeGreaterThan(0);

    // A stream already on the wire is never replayed.
    expect(fetchCalls).toBe(1);
  });

  /**
   * The upstream streamed an answer and closed the stream without ever
   * reporting usage or a finish_reason. The transformer's closing
   * message_delta then carries the router's tokenCount as input, which the
   * background reader caches and the hook can no longer tell apart from a
   * provider counter — so the transformer's marker is what keeps the row
   * honest instead of the (truthy) cached value.
   */
  it("labels a success row whose only input counter was the router estimate", async () => {
    globalThis.fetch = vi.fn(async () =>
      chatSse(
        [
          { id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
          { id: "c1", choices: [{ index: 0, delta: { content: "no usage frame here" }, finish_reason: null }] },
        ],
        true
      )
    ) as any;

    const { server, sentinel } = await buildRuntime();
    const startedAt = new Date().toISOString();
    const hooksDone = sentinel.arm();
    await server.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "x-anthropic-billing-header": "cc_version=9.9" },
      payload: { model: "ccr-opus", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    await hooksDone;

    const rows = usageStore
      .query({ provider: "primary", startTime: startedAt, pageSize: 50 })
      .records.filter((r) => r.model === "model-a");
    expect(rows.length).toBeGreaterThan(0);
    // query() returns records newest-first, so rows[0] is this request's row.
    const row = rows[0];
    expect(row.status).toBe("success");
    // The inclusive total stays unknown (never approximated), and the raw input
    // column is now honestly marked as an estimate instead of masquerading as a
    // provider counter.
    expect(row.effectiveInputTokens).toBeNull();
    expect(row.usageEstimated).toBe(true);
  });
});
